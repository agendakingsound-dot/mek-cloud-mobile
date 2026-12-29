import assert from "node:assert/strict";
import test from "node:test";
import { messageWithCta, normalizeMessageCta } from "../public/assets/message-cta.js";

test("CTA usa um link HTTPS no mesmo texto ou legenda", () => {
  const cta = normalizeMessageCta({ title: " Ver detalhes ", url: "HTTPS://Example.com/evento" });
  assert.deepEqual(cta, { title: "Ver detalhes", url: "https://example.com/evento" });
  const body = messageWithCta("Legenda editada", cta);
  assert.equal(body, "Legenda editada\n\nVer detalhes: https://example.com/evento");
  assert.equal(messageWithCta(body, cta), body);
  assert.equal(messageWithCta("", cta), "Ver detalhes: https://example.com/evento");
  assert.equal(messageWithCta(" Só texto ", null), "Só texto");
});

test("CTA rejeita protocolos, URLs e títulos inválidos", () => {
  for (const url of ["http://example.com", "javascript:alert(1)", "https://", "https://foo@bar.com", "https://example.com/a b"]) {
    assert.equal(normalizeMessageCta({ title: "Abrir", url }), null);
  }
  assert.equal(normalizeMessageCta({ title: "Duas\nlinhas", url: "https://example.com" }), null);
});
