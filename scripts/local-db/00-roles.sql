-- Local journey roles. Not used by hosted Supabase, which already has them.
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE ROLE authenticator NOINHERIT LOGIN PASSWORD 'replace-me';
GRANT anon, authenticated, service_role TO authenticator;
