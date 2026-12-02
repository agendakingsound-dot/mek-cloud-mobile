# Android On · MEK Cloud Mobile v0.4.0-alpha.5

Motor WhatsApp persistente para o ecossistema MEK, com sessão em PostgreSQL e API própria para integração com o MEK ERP.

## Funcionalidades

- Sessão WhatsApp persistente no PostgreSQL.
- Pareamento por código ou QR Code.
- API de mensagens com `API_TOKEN` separado do `ADMIN_TOKEN`.
- Envio de mensagens de texto.
- `requestId` para idempotência e proteção contra duplicidade.
- Histórico de mensagens de entrada e saída no PostgreSQL.
- Painel de administração e caixa de conversas com busca, histórico e respostas.
- Painel de operações com indicadores diários, leads, campanhas, fila persistente e automações.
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
- **Conversas** em `/conversas`. Use a mesma sessão administrativa para consultar o histórico e responder pelo WhatsApp ou pelo Messenger. A janela do Messenger é de até 24 horas após a última mensagem recebida pela Página.
- **Operação** em `/operacao`. A visão geral mostra as conversas, os novos leads, os orçamentos e as reservas registrados no dia, no horário de Brasília. Orçamentos e reservas são registrados quando o lead entra na respectiva etapa.

A caixa de conversas mostra os registros do MEK Cloud Mobile no PostgreSQL. O histórico que existe apenas no aplicativo do WhatsApp fica no celular.

## Campanhas, leads e automações

1. Em **Leads**, cadastre os contatos ou importe uma lista no formato `telefone;nome`, uma linha por contato. Use **Atendimento concluído** para os clientes anteriores. Registre a origem da autorização de quem aceitou receber campanhas. Na importação de contatos existentes, a etapa é preservada e a opção sem autorização mantém o registro anterior.
2. Em **Campanhas**, crie um rascunho como **Agenda de Setembro**, selecione **Clientes anteriores** e informe o nome e idioma de um modelo de Marketing aprovado pela Meta. O público elegível é calculado com base nos contatos cadastrados e autorizados.
3. Revise o total e confirme o início. O sistema cria uma fila persistente com um registro por contato. Os envios ainda pendentes podem ser pausados e retomados. Os recibos mostram a aceitação, o envio, a entrega ou a leitura, conforme a Meta confirma cada evento. Tentativas sem retorno ficam como **Sem confirmação** e não são repetidas automaticamente.
4. Em **Automações**, defina o modelo e o prazo de cada regra antes de ativá-la. **Atendimento 24h** reage a uma mensagem recebida e expira 24 horas após o contato. **Follow-up** parte da etapa de orçamento. **Remarketing** e **Pós-venda** partem da conclusão do atendimento. Os três fluxos proativos exigem autorização registrada. O remarketing usa um modelo de Marketing e as demais regras usam modelos de Utilidade.

### Conectar os canais da Meta

Configure no ambiente de execução da Northflank as variáveis que correspondem aos canais que serão usados. A sessão WhatsApp do painel de administração atende às mensagens individuais. As campanhas e as automações enviam pela API oficial do WhatsApp Business Platform.

| Canal | Configuração |
| --- | --- |
| Aplicativo Meta e webhook | `META_GRAPH_VERSION`, `META_APP_SECRET` e `META_WEBHOOK_VERIFY_TOKEN` |
| WhatsApp Business Platform | `META_WHATSAPP_BUSINESS_ACCOUNT_ID`, `META_WHATSAPP_PHONE_NUMBER_ID` e `META_WHATSAPP_ACCESS_TOKEN`, com permissões `whatsapp_business_management` e `whatsapp_business_messaging` |
| Página do Facebook e Messenger | `META_PAGE_ID` e `META_PAGE_ACCESS_TOKEN`, com permissão `pages_messaging` |

No aplicativo da Meta, use `/webhooks/meta` no domínio HTTPS do MEK Cloud Mobile e o mesmo valor de `META_WEBHOOK_VERIFY_TOKEN`. Assine o campo `messages` da conta do WhatsApp Business e/ou da Página do Facebook. O painel registra quando recebe um evento com assinatura válida do destino configurado. Para a primeira campanha, use um modelo aprovado de texto estático, sem variáveis ou mídia. [Modelos da Meta](https://developers.facebook.com/docs/graph-api/reference/whats-app-business-account/message_templates/) · [Webhooks de Páginas da Meta](https://developers.facebook.com/docs/graph-api/webhooks/getting-started/webhooks-for-pages/) · [Política do WhatsApp Business](https://business.whatsapp.com/policy)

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
