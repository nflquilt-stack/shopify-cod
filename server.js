import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';

const required = ['SHOPIFY_SHOP', 'SHOPIFY_ADMIN_ACCESS_TOKEN', 'SHOPIFY_API_SECRET'];
for (const key of required) {
  if (!process.env[key]) {
    console.error(`Missing required environment variable: ${key}`);
    process.exit(1);
  }
}

const SHOP = process.env.SHOPIFY_SHOP.toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
const ACCESS_TOKEN = process.env.SHOPIFY_ADMIN_ACCESS_TOKEN;
const API_SECRET = process.env.SHOPIFY_API_SECRET;
const API_VERSION = process.env.SHOPIFY_API_VERSION || '2026-07';
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '20kb', type: 'application/json' }));

const orderLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { success: false, message: 'Too many order attempts. Please try again later.' }
});

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !/^[a-f0-9]{64}$/i.test(a) || !/^[a-f0-9]{64}$/i.test(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

// Shopify App Proxy signature: sort all query params except signature,
// concatenate key=value pairs, then HMAC-SHA256 with the app API secret.
function verifyAppProxy(req) {
  const url = new URL(req.originalUrl, 'https://local.invalid');
  const params = new Map();
  for (const [key, value] of url.searchParams.entries()) {
    if (key === 'signature') continue;
    if (!params.has(key)) params.set(key, []);
    params.get(key).push(value);
  }
  const signature = url.searchParams.get('signature');
  const message = [...params.entries()]
    .map(([key, values]) => `${key}=${values.join(',')}`)
    .sort()
    .join('');
  const digest = crypto.createHmac('sha256', API_SECRET).update(message).digest('hex');
  const shop = url.searchParams.get('shop');
  const timestamp = Number(url.searchParams.get('timestamp'));
  const now = Math.floor(Date.now() / 1000);
  return Boolean(
    safeEqualHex(signature, digest) &&
    shop && shop.toLowerCase() === SHOP &&
    Number.isFinite(timestamp) && Math.abs(now - timestamp) <= 5 * 60
  );
}

async function shopifyGraphQL(query, variables = {}) {
  const response = await fetch(`https://${SHOP}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': ACCESS_TOKEN
    },
    body: JSON.stringify({ query, variables })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.errors?.length) {
    console.error('Shopify GraphQL error:', JSON.stringify(payload.errors || payload).slice(0, 2000));
    throw new Error('Shopify could not process this order. Please contact the store.');
  }
  return payload.data;
}

function cleanText(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function splitName(fullName) {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  return { firstName: parts.shift() || 'Customer', lastName: parts.join(' ') || '-' };
}

function normalizeBangladeshPhone(value) {
  const compact = value.replace(/[\s()\-]/g, '');
  if (/^01\d{9}$/.test(compact)) return `+88${compact}`;
  if (/^8801\d{9}$/.test(compact)) return `+${compact}`;
  if (/^\+8801\d{9}$/.test(compact)) return compact;
  return compact;
}

app.get('/health', (_req, res) => res.json({ ok: true, service: 'shopify-cod-backend' }));

app.post('/proxy', orderLimiter, async (req, res) => {
  if (!verifyAppProxy(req)) {
    return res.status(401).json({ success: false, message: 'This order request could not be verified. Please refresh and try again.' });
  }

  try {
    const body = req.body || {};
    const name = cleanText(body.customer?.name, 100);
    const phoneInput = cleanText(body.customer?.phone, 30);
    const phone = normalizeBangladeshPhone(phoneInput);
    const address = cleanText(body.customer?.address, 500);
    const items = Array.isArray(body.items) ? body.items : [];

    if (name.length < 2 || phone.replace(/\D/g, '').length < 7 || address.length < 8) {
      return res.status(400).json({ success: false, message: 'Please enter a valid name, phone number and full delivery address.' });
    }
    if (items.length !== 1) {
      return res.status(400).json({ success: false, message: 'Please order one product at a time.' });
    }

    const variantIdRaw = String(items[0]?.id || '');
    const quantity = Number(items[0]?.quantity);
    if (!/^\d+$/.test(variantIdRaw) || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
      return res.status(400).json({ success: false, message: 'The selected product or quantity is invalid.' });
    }

    const variantGid = `gid://shopify/ProductVariant/${variantIdRaw}`;
    const variantData = await shopifyGraphQL(
      `query CodVariant($id: ID!) {
        productVariant(id: $id) {
          id
          title
          availableForSale
          product { title }
        }
      }`,
      { id: variantGid }
    );
    const variant = variantData?.productVariant;
    if (!variant || !variant.availableForSale) {
      return res.status(409).json({ success: false, message: 'This product is currently unavailable. Please refresh the page.' });
    }

    const customerName = splitName(name);
    const draftCreate = await shopifyGraphQL(
      `mutation CreateCodDraft($input: DraftOrderInput!) {
        draftOrderCreate(input: $input) {
          draftOrder { id }
          userErrors { field message }
        }
      }`,
      {
        input: {
          lineItems: [{ variantId: variantGid, quantity }],
          shippingAddress: {
            ...customerName,
            phone,
            address1: address,
            countryCode: 'BD'
          },
          phone,
          note: `Payment method: Cash on Delivery\nCustomer phone: ${phone}\nOrder placed through the storefront COD popup.`,
          tags: ['COD', 'Storefront COD Popup'],
          customAttributes: [{ key: 'Payment method', value: 'Cash on Delivery' }]
        }
      }
    );

    const createResult = draftCreate?.draftOrderCreate;
    if (createResult?.userErrors?.length || !createResult?.draftOrder?.id) {
      console.error('Draft order validation:', JSON.stringify(createResult?.userErrors || []));
      return res.status(422).json({ success: false, message: 'Shopify could not create this order. Please check the product and try again.' });
    }

    // paymentPending is currently supported but deprecated by Shopify.
    // This completes the draft order into a normal order with payment due (COD).
    const completed = await shopifyGraphQL(
      `mutation CompleteCodDraft($id: ID!) {
        draftOrderComplete(id: $id, paymentPending: true) {
          draftOrder {
            order { id name displayFinancialStatus }
          }
          userErrors { field message }
        }
      }`,
      { id: createResult.draftOrder.id }
    );
    const result = completed?.draftOrderComplete;
    if (result?.userErrors?.length || !result?.draftOrder?.order) {
      console.error('Draft order completion:', JSON.stringify(result?.userErrors || []));
      return res.status(502).json({ success: false, message: 'Your order was received but could not be finalised. Please contact the store before placing it again.' });
    }

    const order = result.draftOrder.order;
    return res.status(200).json({
      success: true,
      order_id: order.id,
      order_number: order.name,
      financial_status: order.displayFinancialStatus,
      message: 'Your Cash on Delivery order has been placed.'
    });
  } catch (error) {
    console.error('COD order error:', error?.message || error);
    return res.status(500).json({ success: false, message: 'Something went wrong while placing your order. Please try again.' });
  }
});

app.use((_req, res) => res.status(404).json({ success: false, message: 'Not found' }));
const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`COD backend listening on port ${port}`));
