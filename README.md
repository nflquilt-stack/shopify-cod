# Palo Alto Shopify COD Backend

This is a single-store Node.js backend for the COD popup in the supplied Palo Alto theme. It receives the storefront request through a Shopify App Proxy, verifies Shopify's proxy signature, checks the selected variant with the Admin GraphQL API, creates a draft order, and completes it as payment-pending (COD).

## Important

- This is a deployable starter, not an already-installed Shopify app. It cannot create orders until you deploy it, configure the Shopify app proxy, and add the store's Admin API access token and API secret as server environment variables.
- Do not put the Admin API token or API secret in theme code, GitHub, or a public document.
- The theme currently posts to `/apps/cod-order`; the App Proxy must use prefix `apps`, subpath `cod-order`, and target this backend's `/proxy` route.
- This version creates one product line per request, matching the supplied theme's current popup JavaScript.
- Shipping fee is not added by this backend because the supplied popup does not collect/display a shipping fee. Configure shipping cost separately before launch if required.

## 1. Deploy the backend

Deploy this folder to a Node.js host (Render, Railway, Fly.io, or your own VPS) with Node.js 20+.

Build command: `npm install`
Start command: `npm start`

Set these environment variables in the host dashboard:

- `SHOPIFY_SHOP`: your exact `store-name.myshopify.com` domain
- `SHOPIFY_ADMIN_ACCESS_TOKEN`: Admin API access token for your app installation
- `SHOPIFY_API_SECRET`: app API secret key (not the API key)
- `SHOPIFY_API_VERSION`: `2026-07`

After deploy, open `https://YOUR-BACKEND-DOMAIN/health`. It should return `{"ok":true,"service":"shopify-cod-backend"}`.

## 2. Create/configure the Shopify app

In Shopify Dev Dashboard, create an app for your store and configure these Admin API scopes:

- `read_products`
- `write_draft_orders`

Install the app on the store and obtain its Admin API access token. Save it only as `SHOPIFY_ADMIN_ACCESS_TOKEN` on the backend host. Add the app's API secret key as `SHOPIFY_API_SECRET`.

Configure the app's App Proxy:

- Subpath prefix: `apps`
- Subpath: `cod-order`
- Proxy URL: `https://YOUR-BACKEND-DOMAIN/proxy`

The resulting storefront path should be `/apps/cod-order`.

The file `shopify.app.toml.example` shows the equivalent configuration shape. Shopify may require you to configure the proxy in the Dev Dashboard depending on how the app was created.

## 3. Confirm theme endpoint

The provided theme already has:

`data-order-endpoint="/apps/cod-order"`

and the JavaScript posts to that endpoint. Do not change it if the App Proxy path is configured as above.

## 4. Test safely

1. Use a duplicate/unpublished theme first.
2. Place a test order with a low-priced product and a valid Bangladesh phone/address.
3. Confirm it appears in Shopify Admin > Orders, tagged `COD` and `Storefront COD Popup`.
4. Confirm its financial status is pending/unpaid.
5. Check that inventory is committed only after the order is completed.
6. Test invalid phone/address, sold-out variant, and repeated clicks.

## How COD is represented

The backend creates a draft order and completes it with `paymentPending: true`, which Shopify currently supports but marks deprecated. This results in a regular order with payment due, appropriate for collecting cash on delivery. Check Shopify's current API documentation before upgrading API versions or changing this flow.

## Troubleshooting

- `401`: App Proxy is missing/misconfigured, wrong API secret, or proxy timestamp/signature failed.
- `403`/GraphQL access error: app is missing `read_products` or `write_draft_orders`, or was not reinstalled after changing scopes.
- `404`: App Proxy path does not point to `/proxy`.
- `500`: inspect backend host logs; never expose tokens in logs or browser code.
