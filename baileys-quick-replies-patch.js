import { readFileSync, writeFileSync } from "node:fs";

// Baileys 7.3.1 does not emit incoming quick reply app-state actions.
const entry = import.meta.resolve("@whiskeysockets/baileys");
const version = JSON.parse(readFileSync(new URL("../package.json", entry), "utf8")).version;
if (version !== "7.3.1") throw new Error("Revise a integração de respostas rápidas para esta versão do Baileys.");

const decoder = new URL("./Utils/chat-utils.js", entry);
const original = readFileSync(decoder, "utf8");
const anchor = "    if (type === 'deviceAgent' || type === 'agentChatAssignment') {";
const handler = `    if (type === 'quick_reply' && action?.quickReplyAction) {
        const { shortcut, message, deleted } = action.quickReplyAction;
        ev.emit('quick-replies.update', { providerId: id, providerTimestamp: action.timestamp?.toString(), shortcut, message, deleted });
        return;
    }
`;
if (!original.includes(handler)) {
  if (original.split(anchor).length !== 2) throw new Error("Ponto de integração de respostas rápidas do Baileys não encontrado.");
  writeFileSync(decoder, original.replace(anchor, handler + anchor));
}

// Pass the existing header MIME through the SDK's native interactive media uploader.
const interactive = new URL("./Utils/interactive-messages.js", entry);
const interactiveSource = readFileSync(interactive, "utf8");
const imageOptions = "result.imageMessage = (await prepareMedia({ image: header.image })).imageMessage;";
const optionsWithMime = "result.imageMessage = (await prepareMedia({ image: header.image, mimetype: header.mimetype })).imageMessage;";
if (!interactiveSource.includes(optionsWithMime)) {
  if (interactiveSource.split(imageOptions).length !== 2) throw new Error("Revise o envio de imagens interativas do Baileys.");
  writeFileSync(interactive, interactiveSource.replace(imageOptions, optionsWithMime));
}
