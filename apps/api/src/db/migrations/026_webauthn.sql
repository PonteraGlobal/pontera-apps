-- 026: security-key (WebAuthn) sign-in for system administrators. Stores only PUBLIC keys. Like the other sign-in tables, these are
-- reached only through the auth service, never through a user-facing query.
CREATE TABLE webauthn_credentials (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id),
  credential_id  text NOT NULL UNIQUE,
  public_key     bytea NOT NULL,
  counter        bigint NOT NULL DEFAULT 0,
  transports     text[] NOT NULL DEFAULT '{}',
  label          text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_used_at   timestamptz
);
CREATE INDEX webauthn_credentials_user_idx ON webauthn_credentials(user_id);
CREATE TABLE webauthn_challenges (
  session_id  uuid NOT NULL REFERENCES sessions(id),
  kind        text NOT NULL CHECK (kind IN ('register','login')),
  challenge   text NOT NULL,
  expires_at  timestamptz NOT NULL,
  PRIMARY KEY (session_id, kind)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON webauthn_credentials, webauthn_challenges TO pontera_app_role;
