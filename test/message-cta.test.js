import assert from "node:assert/strict";
import test from "node:test";
import { normalizeMessageCta } from "../public/assets/message-cta.js";

test("CTA normaliza título e URL HTTPS sem alterar a mensagem", () => {
  const cta = normalizeMessageCta({ title: " Ver detalhes ", url: "HTTPS://Example.com/evento" });
  assert.deepEqual(cta, { title: "Ver detalhes", url: "https://example.com/evento" });
});

test("CTA rejeita protocolos, URLs e títulos inválidos", () => {
  for (const url of ["http://example.com", "javascript:alert(1)", "https://", "https://foo@bar.com", "https://example.com/a b"]) {
    assert.equal(normalizeMessageCta({ title: "Abrir", url }), null);
  }
  assert.equal(normalizeMessageCta({ title: "Duas\nlinhas", url: "https://example.com" }), null);
});
