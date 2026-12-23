export interface Env {
  DB: D1Database;
  // Tests only: the most D1 queries per invocation (query-budget.ts).
  D1_QUERY_LIMIT?: string;
  // The installation's address, for the link in an invitation.
  PUBLIC_BASE_URL: string;
  // The installation's admins, comma-separated: addresses, or *@domain. Only
  // they may create an organisation; empty means nobody.
  INSTANCE_ADMIN_EMAILS?: string;
  // 'single' (default): one organisation, then never another. 'admins': the
  // installation's admins may create several. 'internal': the public demo,
  // where only the bootstrapper makes them (demo/demo.ts).
  ORG_CREATION?: string;
  // The issuer of the installation's login provider: only its people claim an invitation.
  DEFAULT_IDP_ISSUER_URL?: string;
  // Its client there (the bff's), only to tell a provider with restricted
  // clients who may sign in (organizations/client-access.ts).
  DEFAULT_IDP_CLIENT_ID?: string;
  DEFAULT_IDP_CLIENT_SECRET?: string;
  // The demo installation only: the bootstrapper's key, and where "install your own" is.
  BOOTSTRAP_API_KEY?: string;
  DEMO_INSTALL_URL?: string;
  // The installation's key for notifications (notify/web-push.ts), made by the
  // installer. Without it they are not offered.
  WEB_PUSH_KEY?: string;
  // How mail goes out (mail.ts): { provider, apiKey, fromAddress, fromName? },
  // set by the installer. Without it, nothing is mailed.
  MAIL_CONFIG?: string;
  // The installer's key for its quiet check (installer-activity.ts) and the
  // daily notifications (notify/daily.ts); set by the installer.
  INSTALLER_INTERNAL_KEY?: string;
}
