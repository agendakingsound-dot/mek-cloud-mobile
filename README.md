# Android On · MEK Cloud Mobile v0.4.0-alpha.4

Motor WhatsApp persistente para o ecossistema MEK, com sessão em PostgreSQL e API própria para integração com o MEK ERP.

## Funcionalidades

- Sessão WhatsApp persistente no PostgreSQL.
- Pareamento por código ou QR Code.
- API de mensagens com `API_TOKEN` separado do `ADMIN_TOKEN`.
- Envio de mensagens de texto.
- `requestId` para idempotência e proteção contra duplicidade.
- Histórico de mensagens de entrada e saída no PostgreSQL.
- Painel de administração e caixa de conversas com busca, histórico e respostas.
- Registro de status: PENDING, SENT, SERVER_ACK, DELIVERED, READ, PLAYED e ERROR quando disponíveis.
- Base pronta para o MEK AI Core na v0.4.0.

## Variáveis de ambiente

- `DATABASE_URL` — obrigatório.
- `ADMIN_TOKEN` — protege o painel administrativo e pareamento.
- `API_TOKEN` — protege a API usada pelo ERP/integrações.
- `WHATSAPP_SESSION_ID` — opcional; padrão `primary`.
- `WHATSAPP_PHONE_NUMBER` — opcional. Número da conta a vincular, com DDI, como `+5521999999999`. O painel autenticado preenche esse número e o serviço valida a conta salva e a nova conta vinculada.
- `WHATSAPP_WEB_VERSION` — opcional. Revisão de protocolo do WhatsApp Web em três partes, como `2.3000.1056491763`. O código usa essa revisão por padrão, verificada com Baileys v7.0.0-rc14 até a geração do QR Code.
- `MEK_DRY_RUN` — use `1` para verificar o serviço e o PostgreSQL com conexão, envio e exclusão da sessão desativados.
- `PORT` — padrão `8080`.

## Trocar a conta do WhatsApp na Northflank

1. Configure `WHATSAPP_PHONE_NUMBER` e um novo `WHATSAPP_SESSION_ID` nas variáveis de execução do serviço. O novo identificador permite iniciar o vínculo em uma sessão vazia e preservar os registros existentes no PostgreSQL.
2. Após implantar, consulte `GET /health` para confirmar que o banco e o esquema estão disponíveis. Em modo de teste, `GET /api/status` mostra `DRY_RUN`. Para parear, use `MEK_DRY_RUN=0`.
3. Abra o painel MEK Cloud Mobile, autorize com o `ADMIN_TOKEN` e selecione **Gerar código de pareamento**. No Android da conta nova, abra **WhatsApp → Aparelhos conectados → Conectar um aparelho → Vincular com número de telefone** e digite o código. Em outro aparelho, também é possível usar o QR Code.
4. Confirme o número no painel. Depois valide uma mensagem com um destinatário de teste autorizado. Use um `requestId` exclusivo e confirme a entrega no aparelho.

Execute `npm run check` para validar a sintaxe e rodar os testes. Defina `MEK_TEST_DATABASE_URL` com a conexão de um PostgreSQL de teste para incluir os cenários de concorrência e recibos.

## Painéis

- **Administração** em `/`. Acompanhe o serviço, o banco e a conta do WhatsApp. O `ADMIN_TOKEN` libera o pareamento e os controles da sessão.
- **Conversas** em `/conversas`. Use a mesma sessão administrativa para buscar pelo número ou pelo texto, acompanhar o histórico e responder a contatos com número identificado. Conversas armazenadas sem um número identificado aparecem para consulta.

A caixa de conversas mostra os registros do MEK Cloud Mobile no PostgreSQL. O histórico que existe apenas no aplicativo do WhatsApp fica no celular.

## API v1

Todas as rotas abaixo usam:

```http
Authorization: Bearer SEU_API_TOKEN
Content-Type: application/json
```

### Status da API

`GET /api/v1/status`

### Enviar texto

`POST /api/v1/messages/text`

```json
{
  "phone": "5521999999999",
  "message": "Olá! Sua reserva MEK foi confirmada.",
  "requestId": "reserva-641-confirmacao-1"
}
```

Use o mesmo `requestId` para repetir a mesma operação. Uma repetição com o mesmo destinatário e texto retorna o registro existente. Se a primeira tentativa recebeu `WHATSAPP_NOT_CONNECTED`, aguarde a reconexão e repita com o mesmo identificador. Um número ou texto diferente exige outro identificador.

O status `SENT` indica que o conector retornou um identificador do WhatsApp. Consulte o registro para acompanhar a evolução até `DELIVERED` ou `READ` quando o WhatsApp disponibilizar esses recibos.

### Consultar uma mensagem

`GET /api/v1/messages/reserva-641-confirmacao-1`

### Histórico

`GET /api/v1/messages?phone=5521999999999&direction=OUTBOUND&limit=50`

## Próxima fase — v0.4.0

O histórico criado nesta versão será usado pelo MEK AI Core para interpretar conversas, manter contexto por cliente e acionar ferramentas do ERP, agenda, contratos e cobranças.
