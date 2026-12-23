FROM node:22-alpine

WORKDIR /app

# Baileys possui dependências instaladas via Git.
# A imagem Alpine é mínima e não inclui o executável git por padrão.
RUN apk add --no-cache git openssh-client

COPY package.json package-lock.json baileys-quick-replies-patch.js ./
RUN npm ci --omit=dev

# Arquivos da aplicação.
# Hotfixes carregados pelo package.json antes do server.js:
# - single-session-hotfix.js: lock exclusivo da sessão WhatsApp no PostgreSQL
# - dry-run-hotfix.js: bloqueio total do socket com MEK_DRY_RUN=1
COPY server.js db.js auth-store.js whatsapp.js message-store.js identity-resolver.js accounts-store.js accounts-routes.js account-registry.js operations-store.js operations-routes.js meta-channels.js lid-hotfix.js single-session-hotfix.js dry-run-hotfix.js ./
COPY automation-model.js automation-store.js automation-worker.js automation-routes.js ./
COPY bulk-audience.js bulk-campaigns.js ./
COPY media-storage.js whatsapp-message.js inbox-store.js outbound-queue.js ./
COPY quick-replies.js quick-reply-link-preview.js ./
COPY public ./public
COPY test ./test

ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080

USER node:node

CMD ["npm", "start"]
