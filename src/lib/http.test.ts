import { afterEach, beforeEach, expect, it, vi } from "vitest";
let http: typeof import("./http");
const env = { ICD11_CLIENT_ID: "fixture-http-client", ICD11_CLIENT_SECRET: "fixture-http-secret" };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const token = (value = "fixture-http-token") => json({ access_token: value, expires_in: 3600 });
beforeEach(async () => { vi.resetModules(); http = await import("./http"); });
afterEach(() => vi.unstubAllGlobals());
it("reuses a matching credential token across native REST and FHIR", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(token()).mockResolvedValueOnce(json({})).mockResolvedValueOnce(json({})); vi.stubGlobal("fetch", fetcher);
  await http.icd11Fetch("/entity", env); await http.icd11FhirFetch("/fhir/CodeSystem", env);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(Object.fromEntries(new URLSearchParams(fetcher.mock.calls[0][1].body))).toEqual({ client_id: env.ICD11_CLIENT_ID, client_secret: env.ICD11_CLIENT_SECRET, scope: "icdapi_access", grant_type: "client_credentials" });
  expect(fetcher.mock.calls[2][0]).toBe("https://id.who.int/fhir/CodeSystem");
  expect(fetcher.mock.calls[2][1]).toMatchObject({ redirect: "manual", signal: expect.any(AbortSignal) });
});
it("does not reuse tokens after credential rotation", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(token()).mockResolvedValueOnce(json({})).mockResolvedValueOnce(token("rotated-token")).mockResolvedValueOnce(json({})); vi.stubGlobal("fetch", fetcher);
  await http.icd11Fetch("/entity", env); await http.icd11FhirFetch("/fhir/CodeSystem", { ...env, ICD11_CLIENT_SECRET: "rotated-secret" });
  expect(fetcher).toHaveBeenCalledTimes(4); expect(fetcher.mock.calls[3][1].headers.Authorization).toBe("Bearer rotated-token");
});
it("refreshes once after 401 and retains the path, language and total deadline", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(token()).mockResolvedValueOnce(json({}, 401)).mockResolvedValueOnce(token("fresh-token")).mockResolvedValueOnce(json({}, 401)); vi.stubGlobal("fetch", fetcher);
  const signal = AbortSignal.timeout(45000);
  expect((await http.icd11FhirFetch("/fhir/metadata", env, { signal, headers: { "Accept-Language": "es" } })).status).toBe(401);
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(fetcher.mock.calls[3][1]).toMatchObject({ signal, headers: { Authorization: "Bearer fresh-token", "Accept-Language": "es" } });
});
it.each([{ access_token: "x" }, { access_token: "bad token", expires_in: 3600 }, { access_token: "x", expires_in: -1 }])("rejects invalid OAuth responses without leaking their content %#", async raw => {
  const fetcher = vi.fn().mockResolvedValueOnce(json(raw)); vi.stubGlobal("fetch", fetcher);
  await expect(http.icd11FhirFetch("/fhir/metadata", env)).rejects.toMatchObject({ status: 502 }); expect(fetcher).toHaveBeenCalledTimes(1);
});
it("withholds token-endpoint error bodies", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json({ echo: env.ICD11_CLIENT_SECRET }, 400)));
  await expect(http.icd11FhirFetch("/fhir/metadata", env)).rejects.toMatchObject({ status: 400, message: "ICD-11 token fetch failed (400); check Worker credentials" });
});
it("deduplicates concurrent cold-start OAuth token fetches via single-flight promise (LH-5)", async () => {
  let tokenCalls = 0;
  let releaseToken!: () => void;
  const tokenGate = new Promise<void>(r => { releaseToken = r; });
  const fetcher = vi.fn(async (url: string) => {
    if (url.includes("/connect/token")) {
      tokenCalls += 1;
      await tokenGate;
      return token("single-flight-token");
    }
    return json({ ok: true });
  });
  vi.stubGlobal("fetch", fetcher);

  const calls = Promise.all([
    http.icd11Fetch("/entity/1", env),
    http.icd11Fetch("/entity/2", env),
    http.icd11Fetch("/entity/3", env),
    http.icd11Fetch("/entity/4", env),
  ]);
  await Promise.resolve();
  releaseToken();
  const responses = await calls;
  expect(responses.every(r => r.status === 200)).toBe(true);
  expect(tokenCalls).toBe(1);
});
it("does not wipe a freshly refreshed token when a stale concurrent 401 arrives late (LH-5)", async () => {
  let tokenIssued = 0;
  let releaseSlow401!: () => void;
  const slow401Gate = new Promise<void>(r => { releaseSlow401 = r; });

  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("/connect/token")) {
      tokenIssued += 1;
      return token(`token-${tokenIssued}`);
    }
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    if (url.endsWith("/entity/fast") && auth === "Bearer token-1") return json({}, 401);
    if (url.endsWith("/entity/slow") && auth === "Bearer token-1") {
      await slow401Gate;
      return json({}, 401);
    }
    if (auth === "Bearer token-2") return json({ ok: true, url });
    return json({}, 500);
  });
  vi.stubGlobal("fetch", fetcher);

  // Prime cache with token-1
  const warm = await http.icd11Fetch("/entity/warm", env);
  expect(warm.status).toBe(500); // token-1 not accepted on /warm, just verifying token-1 is cached
  expect(tokenIssued).toBe(1);

  // Start slow request (uses token-1 and will return stale 401 later)
  const slowPromise = http.icd11Fetch("/entity/slow", env);
  await Promise.resolve();
  await Promise.resolve();

  // Fast request gets 401 on token-1, refreshes to token-2, and succeeds
  const fastResp = await http.icd11Fetch("/entity/fast", env);
  expect(fastResp.status).toBe(200);
  expect(tokenIssued).toBe(2);

  // Now release the stale 401 on slow request — it MUST reuse cached token-2 instead of wiping it!
  releaseSlow401();
  const slowResp = await slowPromise;
  expect(slowResp.status).toBe(200);
  expect(tokenIssued).toBe(2);
});
