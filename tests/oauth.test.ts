import { describe, expect, it } from "vitest";
import {
  authorizationServerMetadata,
  authorizePage,
  htmlEscape,
  isValidRedirectUri,
  parseUrlEncoded,
  pkceChallenge,
  protectedResourceMetadata,
} from "../src/oauth";

describe("oauth metadata", () => {
  it("advertises the unified /mcp resource and OAuth endpoints", () => {
    const prm = protectedResourceMetadata("https://msg.example.com");
    expect(prm.resource).toBe("https://msg.example.com/mcp");
    expect(prm.authorization_servers).toEqual(["https://msg.example.com"]);

    const asm = authorizationServerMetadata("https://msg.example.com");
    expect(asm.issuer).toBe("https://msg.example.com");
    expect(asm.authorization_endpoint).toBe("https://msg.example.com/oauth/authorize");
    expect(asm.token_endpoint).toBe("https://msg.example.com/oauth/token");
    expect(asm.registration_endpoint).toBe("https://msg.example.com/oauth/register");
    expect(asm.code_challenge_methods_supported).toEqual(["S256"]);
    expect(asm.token_endpoint_auth_methods_supported).toEqual(["none"]);
    expect(asm.authorization_response_iss_parameter_supported).toBe(true);
  });
});

describe("pkceChallenge", () => {
  it("matches the RFC 7636 test vector", async () => {
    expect(await pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });
});

describe("isValidRedirectUri", () => {
  it("accepts https and localhost http, rejects everything else", () => {
    expect(isValidRedirectUri("https://chatgpt.com/connector_platform_oauth_redirect")).toBe(true);
    expect(isValidRedirectUri("http://127.0.0.1:8787/callback")).toBe(true);
    expect(isValidRedirectUri("http://localhost/cb")).toBe(true);
    expect(isValidRedirectUri("http://evil.example.com/cb")).toBe(false);
    expect(isValidRedirectUri("https://example.com/cb#frag")).toBe(false);
    expect(isValidRedirectUri("javascript:alert(1)")).toBe(false);
    expect(isValidRedirectUri("")).toBe(false);
  });
});

describe("authorize page", () => {
  it("escapes HTML and keeps the hidden fields", () => {
    expect(htmlEscape('"><script>')).toBe("&quot;&gt;&lt;script&gt;");
    const html = authorizePage({
      client_id: "cid_1",
      redirect_uri: "https://example.com/cb",
      state: "s1",
      code_challenge: "abc",
      code_challenge_method: "S256",
      scope: "agmsg",
      resource: "https://msg.example.com/mcp",
    });
    expect(html).toContain('name="pair_code"');
    expect(html).toContain('value="cid_1"');
    expect(html).toContain("authorize");
  });

  it("shows an error message when provided", () => {
    const html = authorizePage(
      {
        client_id: "cid_1",
        redirect_uri: "https://example.com/cb",
        state: "",
        code_challenge: "abc",
        code_challenge_method: "S256",
        scope: "",
        resource: "",
      },
      "bad <code>",
    );
    expect(html).toContain("bad &lt;code&gt;");
  });
});

describe("parseUrlEncoded", () => {
  it("parses form bodies", () => {
    expect(parseUrlEncoded("grant_type=authorization_code&code=abc&x=1")).toEqual({
      grant_type: "authorization_code",
      code: "abc",
      x: "1",
    });
  });
});
