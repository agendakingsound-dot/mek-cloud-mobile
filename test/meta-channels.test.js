import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { MetaChannels, MetaGraphError, parseMetaWebhook, verifyMetaWebhookSignature } from '../meta-channels.js';

const env = {
  META_GRAPH_VERSION: 'v27.0',
  META_PAGE_ID: '12345',
  META_PAGE_ACCESS_TOKEN: 'example-page-token',
  META_WHATSAPP_PHONE_NUMBER_ID: '23456',
  META_WHATSAPP_BUSINESS_ACCOUNT_ID: '34567',
  META_WHATSAPP_ACCESS_TOKEN: 'example-wa-token',
  META_WEBHOOK_VERIFY_TOKEN: 'example-verify',
  META_APP_SECRET: 'example-secret',
};
const phone = '12025550142';
const identity = { templateName: 'agenda_de_setembro', language: 'pt_BR' };
const body = { type: 'BODY', text: 'Conheça nossa agenda.' };
const approvedTemplate = {
  name: identity.templateName,
  language: identity.language,
  status: 'APPROVED',
  category: 'MARKETING',
  components: [body],
};
const reference = 'example-campaign-message';
const send = { ...identity, phone: '+' + phone, reference };

function clientWith(fetchImpl) {
  return new MetaChannels({ env, fetchImpl });
}

test('Meta readiness distinguishes configured channels and never calls the API', () => {
  const fetchImpl = () => assert.fail('Readiness should not call the API');
  const configured = clientWith(fetchImpl).getChannelStatus();
  assert.equal(configured.facebook.status, 'CONFIGURED');
  assert.equal(configured.messenger.status, 'CONFIGURED');
  assert.equal(configured.whatsappBusiness.status, 'CONFIGURED');
  assert.doesNotMatch(JSON.stringify(configured), /example-.*token/);

  const incomplete = new MetaChannels({ env: { ...env, META_APP_SECRET: '' }, fetchImpl }).getChannelStatus();
  assert.equal(incomplete.facebook.status, 'CONFIGURED');
  assert.equal(incomplete.messenger.status, 'SETUP_REQUIRED');
  assert.equal(incomplete.whatsappBusiness.status, 'SETUP_REQUIRED');
});

test('finds the approved template in the requested locale using a cursor on the Graph host', async () => {
  const requested = [];
  const client = clientWith((url, request) => {
    requested.push(url);
    assert.equal(url.origin, 'https://graph.facebook.com');
    assert.equal(url.pathname, '/v27.0/34567/message_templates');
    assert.equal(url.searchParams.get('name'), identity.templateName);
    assert.equal(request.headers.Authorization, 'Bearer example-wa-token');
    assert.equal(request.redirect, 'error');
    assert.equal(request.signal.aborted, false);

    if (requested.length === 1) {
      return Response.json({
        data: [{ ...approvedTemplate, language: 'en_US' }],
        paging: { next: 'https://untrusted.invalid/?access_token=example', cursors: { after: 'next+page' } },
      });
    }
    return Response.json({ data: [approvedTemplate] });
  });

  assert.deepEqual(await client.approvedTemplate(identity), { ...identity, category: 'MARKETING' });
  assert.equal(requested.length, 2);
  assert.equal(requested[1].searchParams.get('after'), 'next+page');
  assert.equal(requested[1].searchParams.has('access_token'), false);
});

test('lists approved static templates and rejects unavailable or parameterized templates', async () => {
  const staticLink = { type: 'BUTTONS', buttons: [{ type: 'URL', url: 'https://example.com/agenda' }] };
  const approvedWithLink = { ...approvedTemplate, components: [body, staticLink] };
  const variants = [
    [{ type: 'BODY', text: 'Olá {{nome}}' }],
    [body, { type: 'HEADER', format: 'IMAGE' }],
    [body, { type: 'BUTTONS', buttons: [{ type: 'URL', url: 'https://example.com/%7B%7B1%7D%7D' }] }],
    [body, { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Parar' }] }],
    [],
  ];

  const available = clientWith(() => Response.json({ data: [approvedWithLink] }));
  assert.deepEqual(await available.listApprovedTemplates(), [{ ...identity, category: 'MARKETING' }]);
  for (const components of variants) {
    const client = clientWith(() => Response.json({ data: [{ ...approvedTemplate, components }] }));
    assert.deepEqual(await client.listApprovedTemplates(), []);
    await assert.rejects(client.approvedTemplate(identity), { code: 'META_TEMPLATE_UNSUPPORTED' });
  }
  const pending = clientWith(() => Response.json({ data: [{ ...approvedTemplate, status: 'PAUSED' }] }));
  assert.deepEqual(await pending.listApprovedTemplates(), []);
  await assert.rejects(pending.approvedTemplate(identity), { code: 'META_TEMPLATE_NOT_APPROVED' });
  await assert.rejects(pending.approvedTemplate({ language: identity.language }), { code: 'META_TEMPLATE_INVALID' });
});

test('sends WhatsApp templates and Messenger responses using their documented request shapes', async () => {
  const requests = [];
  const client = clientWith((url, options) => {
    requests.push({ path: url.pathname, options, payload: JSON.parse(options.body) });
    if (url.pathname === '/v27.0/23456/messages') return Response.json({ messages: [{ id: 'wamid.example' }] });
    return Response.json({ message_id: 'mid.example' });
  });

  assert.deepEqual(await client.sendWhatsAppTemplate(send), { messageId: 'wamid.example' });
  assert.equal(requests[0].path, '/v27.0/23456/messages');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer example-wa-token');
  assert.deepEqual(requests[0].payload, {
    messaging_product: 'whatsapp',
    to: phone,
    type: 'template',
    template: { name: identity.templateName, language: { code: identity.language } },
    biz_opaque_callback_data: reference,
  });

  assert.deepEqual(await client.sendMessengerText({ recipient: '1001', text: 'Olá!' }), { messageId: 'mid.example' });
  assert.equal(requests[1].path, '/v27.0/12345/messages');
  assert.equal(requests[1].options.headers.Authorization, 'Bearer example-page-token');
  assert.deepEqual(requests[1].payload, {
    recipient: { id: '1001' }, messaging_type: 'RESPONSE', message: { text: 'Olá!' },
  });

  await assert.rejects(client.sendWhatsAppTemplate({ ...send, phone: '9876' }), { code: 'META_RECIPIENT_INVALID' });
  await assert.rejects(client.sendWhatsAppTemplate({ ...send, reference: '🔥'.repeat(129) }), { code: 'META_REFERENCE_INVALID' });
  assert.equal(requests.length, 2);
});

test('permits retry after acknowledged throttling and marks ambiguous sends as uncertain', async () => {
  const cases = [
    [() => new Response(null, { status: 429, headers: { 'Retry-After': '90000' } }), 'META_TEMPORARY', 3600],
    [() => Response.json({ error: { code: 130429 } }, { status: 400, headers: { 'Retry-After': '27' } }), 'META_TEMPORARY', 27],
    [() => Response.json({ error: { message: 'example-wa-token' } }, { status: 401 }), 'META_REJECTED', null],
    [() => Response.json({ error: { code: 130429 } }, { status: 500 }), 'META_SEND_UNCERTAIN', null],
    [() => new Response(null, { status: 408 }), 'META_SEND_UNCERTAIN', null],
    [() => Response.json({ messages: [] }), 'META_SEND_UNCERTAIN', null],
    [() => { throw new Error('example network error'); }, 'META_SEND_UNCERTAIN', null],
  ];
  for (const [respond, code, retryAfterSeconds] of cases) {
    let calls = 0;
    const client = clientWith(() => {
      calls += 1;
      return respond();
    });
    await assert.rejects(client.sendWhatsAppTemplate(send), (error) => {
      assert.ok(error instanceof MetaGraphError);
      assert.doesNotMatch(error.message, /example-wa-token|example network error/);
      assert.equal(error.code, code);
      assert.equal(error.retryable, code === 'META_TEMPORARY');
      assert.equal(error.uncertain, code === 'META_SEND_UNCERTAIN');
      assert.equal(error.retryAfterSeconds, retryAfterSeconds);
      return true;
    });
    assert.equal(calls, 1);
  }

  const readFailure = clientWith(() => new Response(null, { status: 503 }));
  await assert.rejects(readFailure.approvedTemplate(identity), { retryable: true, uncertain: false });
});

test('verifies the signature over the exact raw request bytes', () => {
  const raw = Buffer.from('{ "mensagem": "olá" }');
  const header = 'sha256=' + createHmac('sha256', env.META_APP_SECRET).update(raw).digest('hex');
  assert.equal(verifyMetaWebhookSignature(raw, header, env.META_APP_SECRET), true);
  assert.equal(verifyMetaWebhookSignature(Buffer.from(JSON.stringify(JSON.parse(raw))), header, env.META_APP_SECRET), false);
  assert.equal(verifyMetaWebhookSignature(raw, 'sha256=123', env.META_APP_SECRET), false);
  assert.equal(verifyMetaWebhookSignature(raw, header, ''), false);
  assert.equal(verifyMetaWebhookSignature(raw, ['bad', header], env.META_APP_SECRET), false);
});

test('parses WhatsApp messages and receipts with channel destination and send reference', () => {
  const value = {
    metadata: { phone_number_id: env.META_WHATSAPP_PHONE_NUMBER_ID },
    contacts: [{ wa_id: phone, profile: { name: 'Contato fictício' } }],
    messages: [
      {
        from: phone,
        id: 'wamid.in',
        timestamp: '1780000000',
        type: 'interactive',
        interactive: { button_reply: { title: 'Quero saber mais' } },
      },
      { from: phone, id: 'invalid', timestamp: null },
      null,
    ],
    statuses: [{ id: 'wamid.out', status: 'delivered', timestamp: '1780000001', biz_opaque_callback_data: reference }],
  };
  const result = parseMetaWebhook({
    object: 'whatsapp_business_account', entry: [{ changes: [null, { field: 'messages', value }] }],
  });
  assert.deepEqual(result, {
    messages: [{
      channel: 'WHATSAPP', sender: phone, id: 'wamid.in', timestamp: new Date(1780000000000).toISOString(),
      text: 'Quero saber mais', name: 'Contato fictício', type: 'INTERACTIVE', destinationId: env.META_WHATSAPP_PHONE_NUMBER_ID,
    }],
    receipts: [{
      messageId: 'wamid.out', status: 'DELIVERED', occurredAt: new Date(1780000001000).toISOString(),
      destinationId: env.META_WHATSAPP_PHONE_NUMBER_ID, reference,
    }],
  });
});

test('parses inbound Messenger messages while ignoring echoes and mismatched page IDs', () => {
  const event = {
    sender: { id: '1001' },
    recipient: { id: env.META_PAGE_ID },
    timestamp: 1780000000000,
    message: { mid: 'mid.in', text: 'Olá' },
  };
  const result = parseMetaWebhook({
    object: 'page',
    entry: [{
      id: env.META_PAGE_ID,
      messaging: [
        event,
        { ...event, message: { ...event.message, is_echo: true } },
        { ...event, recipient: { id: '123' } },
        { ...event, message: undefined, read: { watermark: 1780000000001 } },
        null,
      ],
    }],
  });
  assert.deepEqual(result, {
    messages: [{
      channel: 'MESSENGER', sender: '1001', id: 'mid.in', timestamp: new Date(event.timestamp).toISOString(),
      text: 'Olá', name: null, type: 'TEXT', destinationId: env.META_PAGE_ID,
    }],
    receipts: [],
  });
  assert.deepEqual(parseMetaWebhook(null), { messages: [], receipts: [] });
});
