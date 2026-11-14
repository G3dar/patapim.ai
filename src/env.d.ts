/// <reference types="astro/client" />

type Runtime = import('@astrojs/cloudflare').Runtime<Env>;

interface Env {
  STRIPE_SECRET_KEY: string;
  STRIPE_WEBHOOK_SECRET: string;
  STRIPE_PRICE_PRO_MONTHLY: string;
  STRIPE_PRICE_LIFETIME: string;
  SITE_URL: string;
  LICENSES: KVNamespace;
  FEEDBACK: KVNamespace;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  SESSIONS: KVNamespace;
  DEEP_TESTS: KVNamespace;
  RELEASES: R2Bucket;
  MKT_PUSH_SECRET: string;
  // Signs the remote-MCP OAuth codes / access tokens (lib/mcp/oauth.ts).
  // Set with: wrangler secret put MCP_OAUTH_SECRET
  MCP_OAUTH_SECRET: string;
  DISCORD_BOT_TOKEN: string;
  DISCORD_CHANNEL_ID: string;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  TELEGRAM_INSTANCE: DurableObjectNamespace;
  AI: Ai;
}

declare namespace App {
  interface Locals extends Runtime {
    locale?: import('./i18n').Locale;
  }
}
