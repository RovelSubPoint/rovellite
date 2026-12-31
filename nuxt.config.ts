// https://nuxt.com/docs/api/configuration/nuxt-config
import process from 'node:process'

export default defineNuxtConfig({
  modules: [
    '@nuxt/eslint',
    '@nuxt/ui',
    '@nuxtjs/google-fonts',
    '@nuxt/fonts',
    '@nuxt/image',
    '@pinia/nuxt',
    '@vueuse/nuxt',
    'nuxt-echarts',
    'nuxt-api-shield',
  ],
  // configuration for components in pages folders
  pages: {
    pattern: ['**/*.vue', '!**/components/**'],
  },
  // configuration for components in pages folders
  components: [
    '~/components',
    {
      path: '~/pages',
      pattern: '**/components/**',
      pathPrefix: false,
    },
  ],
  imports: {
    autoImport: true,
  },
  devtools: {
    enabled: true,
  },
  app: {
    head: {
      title: 'RovelSub-Point',
      // link: [{ rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' },],
      meta: [
        // a short description of the page. In some situations, this description is used in the snippet shown in search results.
        {
          name: 'description',
          content:
            'RovelSub Point Utility Application.',
        },
        { name: 'author', content: 'Suleiman Hamza' },
        { name: 'creator', content: 'ROVEL' },
        // The title of your page without any branding such as your site name.
        { property: 'og:title', content: 'RovelSub Point' },
        // A brief description of the content, usually between 2 and 4 sentences.
        {
          property: 'og:description',
          content:
            'Access airtime, data, subscriptions, and pay bills in one platform.',
        },
        // The URL of the image that appears when someone shares the content.
        // https://developers.facebook.com/docs/sharing/webmasters#images
        { property: 'og:image', content: 'https://rovellite.vercel.app/images/landing-page/rovel-new-logo.png' },
        { property: 'og:type', content: 'website' },
        // The canonical URL for your page.
        { property: 'og:url', content: 'https://rovellite.vercel.app/' },
        { name: 'twitter:card', content: 'summary_large_image' },
        { name: 'twitter:image', content: 'https://rovellite.vercel.app/images/landing-page/rovel-new-logo.png' },
        { name: 'twitter:site', content: '@thee_hamza001' },
      ],
    },
  },

  css: ['~/assets/css/main.css'],
  ui: {
    colorMode: false,
  },
  runtimeConfig: {
    siteUrl: process.env.NUXT_SITE_URL ?? '',
    CORALPAY_USERNAME: process.env.CORALPAY_USERNAME,
    CORALPAY_PASSWORD: process.env.CORALPAY_PASSWORD,
    // CORALPAY_ENV picks the URL: 'sandbox' (default when unset) → CORALPAY_SANDBOX_BASE_URL,
    // 'production' → CORALPAY_BASE_URL (never falls back to sandbox). See coralpay-service.ts.
    CORALPAY_ENV: process.env.CORALPAY_ENV,
    CORALPAY_BASE_URL: process.env.CORALPAY_BASE_URL,
    CORALPAY_SANDBOX_BASE_URL: process.env.CORALPAY_SANDBOX_BASE_URL,
    // Gift cards and eSIMs. Not sold until these are set (the rate is an optional override); no staging fallback, so production can't sell test codes
    sochitelBaseUrl: process.env.SOCHITEL_BASE_URL ?? '',
    sochitelUserId: process.env.SOCHITEL_USER_ID ?? '',
    sochitelPrivateKeyBase64: process.env.SOCHITEL_PRIVATE_KEY_BASE64 ?? '',
    sochitelUsdNgnRate: process.env.SOCHITEL_USD_NGN_RATE ?? '',
    sochitelMarginPercent: process.env.SOCHITEL_MARGIN_PERCENT ?? '',
    // 32 random bytes in base64. Changing it makes saved card codes unreadable
    voucherEncryptionKey: process.env.VOUCHER_ENCRYPTION_KEY ?? '',
    SECRET_KEY: process.env.PAYSTACK_SECRET_KEY,
    // PALMPAY_BACKEND_PUBLIC_KEY: process.env.PALMPAY_BACKEND_PUBLIC_KEY,
    palmpayAppId: process.env.PALMPAY_APP_ID ?? '',
    palmpayBaseUrl: process.env.PALMPAY_BASE_URL ?? '',
    palmpayPrivateKey: process.env.PALMPAY_PRIVATE_KEY ?? '',
    palmpayPublicKey: process.env.PALMPAY_PUBLIC_KEY ?? '',
    // `on`: loading the wallet also asks PalmPay for new deposits. For testing without a webhook
    palmpayDepositPolling: process.env.PALMPAY_DEPOSIT_POLLING === 'on',
    easeidBaseUrl: process.env.EASEID_BASE_URL ?? '',
    // Vercel sends this with each cron call (vercel.json); without it /api/cron/* stays closed
    cronSecret: process.env.CRON_SECRET ?? '',
    // `off`: create accounts without our own BVN check and rely on PalmPay's (their check is down)
    bvnPrecheck: process.env.BVN_PRECHECK !== 'off',
    // Firebase Admin SDK
    // Private keys (Server-side only)
    firebaseAdminServiceAccount: process.env.FIREBASE_SERVICE_ACCOUNT_JSON
      ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)
      : null,
    // firebaseAdminServiceAccount: JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '{}'),

    // Supabase SERVICE ROLE (server only)
    supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY,

    // Cloudinary (server only — the API secret must never reach the client)
    cloudinaryCloudName: process.env.CLOUDINARY_CLOUD_NAME ?? '',
    cloudinaryApiKey: process.env.CLOUDINARY_API_KEY ?? '',
    cloudinaryApiSecret: process.env.CLOUDINARY_API_SECRET ?? '',

    public: {
      firebase: {
        apiKey: process.env.FIREBASE_API_KEY,
        authDomain: process.env.FIREBASE_AUTH_DOMAIN,
        projectId: process.env.FIREBASE_PROJECT_ID,
        storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
        messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID,
        appId: process.env.FIREBASE_APP_ID,
        measurementId: process.env.FIREBASE_MEASUREMENT_ID,
      },

      // Flattened & explicit (matches server usage)
      supabaseUrl: process.env.SUPABASE_URL ?? '',
      supabaseAnonKey: process.env.SUPABASE_KEY ?? '',

      PALMPAY_MERCHANT_ID: 125010905579101,
    },
  },

  routeRules: {
    '/': { prerender: true },
  },

  compatibilityDate: '2025-01-15',

  // Nitro storage driver for CoralPay Redis caching
  // When REDIS_URL is set, uses Redis; otherwise falls back to in-memory storage.
  nitro: {
    experimental: {
      tasks: true,
    },
    // Only fire on a long-running server (dev, VPS). On Vercel the same jobs run
    // from vercel.json through /api/cron/*: keep both schedules the same.
    scheduledTasks: {
      // Run CoralPay catalog sync nightly at 2:00 AM
      '0 2 * * *': ['sync-coralpay-catalog'],
      '15 2 * * *': ['sync-sochitel-catalog'],
      // Settle vendor orders left pending. Daily because Vercel Hobby rejects
      // crons more frequent than once a day; on a paid plan or a long-running
      // host use e.g. '*/15 * * * *'. Admins can run it any time via
      // POST /api/admin/reconcile-orders.
      '30 2 * * *': ['reconcile-vendor-orders'],
    },
    storage: {
      redis: {
        driver: process.env.REDIS_URL ? 'redis' : 'memory',
        ...(process.env.REDIS_URL ? { url: process.env.REDIS_URL } : {}),
      },
      shield: {
        driver: process.env.REDIS_URL ? 'redis' : 'memory',
        ...(process.env.REDIS_URL ? { url: process.env.REDIS_URL } : {}),
      },
    },
  },
  vite: {
    server: {
      allowedHosts: ['handful-hangup-crushing.ngrok-free.dev'],
    },
    optimizeDeps: {
      include: [
        '@supabase/supabase-js',
        '@tanstack/vue-table',
        '@unovis/ts',
        '@unovis/vue',
        'embla-carousel-vue',
        'firebase/app',
        'firebase/auth',
        'maska/vue',
        'zod',
      ],
    },
  },
  eslint: {
    config: {
      standalone: false,
      stylistic: true,
    },
  },

  googleFonts: {
    families: {
      Poppins: true,
      Inter: '200..700',
    },
    preload: true,
    // display: 'swap',
  },

  nuxtApiShield: {
    limit: {
      max: 100,
      duration: 60,
      ban: 300,
    },
    security: {
      trustXForwardedFor: true,
    },
    routes: [
      { path: '/api/auth/login', max: 5, duration: 60, ban: 300 },
      { path: '/api/auth/signup', max: 3, duration: 60, ban: 300 },
      { path: '/api/auth/forgot-password', max: 3, duration: 60, ban: 300 },
      { path: '/api/bvn/verify', max: 3, duration: 60, ban: 300 },
      { path: '/api/checkout', max: 20, duration: 60, ban: 300 },
      { path: '/api/virtual-account/*', pattern: true, max: 20, duration: 60, ban: 300 },
      { path: '/api/webhook/palmpay', max: 50, duration: 60, ban: 300 },
      { path: '/api/user/avatar', max: 10, duration: 60, ban: 300 },
      { path: '/api/user/change-password', max: 5, duration: 60, ban: 300 },
      { path: '/api/user/delete-account', max: 3, duration: 60, ban: 300 },
      { path: '/api/customer-enquiry', max: 10, duration: 60, ban: 300 },
      { path: '/api/admin/coral-pay/process-payment', max: 5, duration: 60, ban: 300 },
      { path: '/api/admin/coral-pay/payment-lookup', max: 20, duration: 60, ban: 300 },
      { path: '/api/admin/virtual-account/query-one', max: 20, duration: 60, ban: 300 },
      { path: '/api/admin/reconcile-orders', max: 5, duration: 60, ban: 300 },
      { path: '/api/admin/sync-sochitel', max: 5, duration: 60, ban: 300 },
      { path: '/api/admin/orders/*', pattern: true, max: 10, duration: 60, ban: 300 },
    ],
  },
})
