import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "../src/proxy";

const send = (method: string, headers: Record<string, string>) =>
  proxy(
    new NextRequest("http://localhost:3000/api/executions", {
      method,
      headers: { host: "localhost:3000", ...headers },
    }),
  ).status;

describe("requests from another website", () => {
  it("cannot change the journal", () => {
    expect(send("POST", { "sec-fetch-site": "cross-site" })).toBe(403);
    expect(send("DELETE", { "sec-fetch-site": "same-site" })).toBe(403);
    expect(send("POST", { origin: "https://evil.example" })).toBe(403);
    expect(send("POST", { origin: "null" })).toBe(403);
  });

  it("leaves the app, scripts and a reverse proxy alone", () => {
    expect(send("POST", { "sec-fetch-site": "same-origin" })).toBe(200);
    expect(send("POST", { origin: "http://localhost:3000" })).toBe(200);
    expect(
      send("POST", {
        origin: "https://pi.example.ts.net",
        "x-forwarded-host": "pi.example.ts.net",
      }),
    ).toBe(200);
    expect(send("POST", {})).toBe(200);
    expect(send("GET", { "sec-fetch-site": "cross-site" })).toBe(200);
  });
});
