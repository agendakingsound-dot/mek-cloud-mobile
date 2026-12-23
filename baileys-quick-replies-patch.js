import { readFileSync, writeFileSync } from "node:fs";

// Baileys 7.0.2 can write quick replies, but does not emit their incoming app-state actions.
const entry = import.meta.resolve("@whiskeysockets/baileys");
const version = JSON.parse(readFileSync(new URL("../package.json", entry), "utf8")).version;
if (version !== "7.0.2") throw new Error("Revise a integração de respostas rápidas para esta versão do Baileys.");

const decoder = new URL("./Utils/chat-utils.js", entry);
const original = readFileSync(decoder, "utf8");
const anchor = "    if (action?.muteAction) {";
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
