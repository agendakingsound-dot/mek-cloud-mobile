import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { getQuickReplyLinkPreview, toWhatsAppLinkPreview } from "../quick-reply-link-preview.js";

const publicAddress = [{ address: "93.184.216.34", family: 4 }];
const response = (statusCode, mime, content = "") => ({
  statusCode, headers: { "content-type": mime }, body: Readable.from([Buffer.from(content)]),
});

test("Baileys compatível recebe prévia explícita de URL pública, com título e descrição", async () => {
  const seen = [];
  const preview = await getQuickReplyLinkPreview("Veja https://example.com/page.", {
    resolve: async (hostname, options) => {
      assert.equal(hostname, "example.com");
      assert.deepEqual(options, { family: 4, all: true });
      return publicAddress;
    },
    send: async (url, options) => {
      assert.equal(options.maxRedirections, 0);
      seen.push(url.href);
      return response(200, "text/html; charset=utf-8", '<head><title>Título</title>' +
        '<meta content="A &amp; B" name="description"><meta property="og:image" content="http://localhost/thumb.jpg"></head>');
    },
  });
  assert.deepEqual(seen, ["https://example.com/page"]);
  assert.deepEqual(preview, { url: seen[0], matchedText: seen[0], domain: "example.com",
    title: "Título", description: "A & B", thumbnail: null });
  assert.deepEqual(toWhatsAppLinkPreview(preview), {
    "canonical-url": seen[0], "matched-text": seen[0], title: "Título", description: "A & B",
  });
});

test("preview bloqueia destinos não públicos e ignora redirecionamentos e falhas", async () => {
  const noRequest = async () => assert.fail("Destino bloqueado não deve receber nenhuma solicitação");
  const options = { enabled: true, resolve: async () => [{ address: "127.0.0.1" }], send: noRequest };
  for (const url of ["http://localhost", "http://127.0.0.1", "http://169.254.169.254", "http://10.0.0.1",
    "https://example.com", "file:///arquivo", "https://[::1]"]) {
    assert.equal(await getQuickReplyLinkPreview(url, options), null);
  }
  let count = 0;
  const configured = { resolve: async () => publicAddress, send: async () => {
    count++;
    return response(302, "text/html");
  } };
  assert.equal(await getQuickReplyLinkPreview("https://example.com", configured), null);
  assert.equal(count, 1);
  assert.equal(await getQuickReplyLinkPreview("https://example.com", { ...configured, enabled: false }), null);
  assert.equal(count, 1);
  assert.equal(await getQuickReplyLinkPreview("https://example.com", { ...configured,
    send: async () => { throw new Error("UNAVAILABLE"); } }), null);
  assert.equal(toWhatsAppLinkPreview(null), null);
});
