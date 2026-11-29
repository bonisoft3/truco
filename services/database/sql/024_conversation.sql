SET lock_timeout = '5s';
SET statement_timeout = '60s';

-- tier: any
-- Conversation state beside Truco's match surface. Only the bridge's owner
-- connection reaches this schema; matches change only through surface rows.
CREATE SCHEMA IF NOT EXISTS conversation;
REVOKE ALL ON SCHEMA conversation FROM PUBLIC;

-- An operator-provisioned conversation acting as one seat. `player` and
-- `house` are the accounts the bridge acts as; shared-hand means everyone in
-- the conversation sees and moves that seat.
CREATE TABLE IF NOT EXISTS conversation.binding (
  id uuid PRIMARY KEY,
  transport text NOT NULL CHECK (transport IN ('browser', 'whatsapp', 'xmpp')),
  conversation text NOT NULL CHECK (char_length(conversation) <= 128),
  audience text NOT NULL CHECK (audience IN ('private', 'shared-hand')),
  player uuid NOT NULL UNIQUE,
  house uuid NOT NULL UNIQUE,
  room uuid,
  frame uuid,
  is_guest boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  UNIQUE (transport, conversation)
);

-- Credentials for the scoped RFC 7395 XMPP-over-WebSocket transport (Converse.js).
CREATE TABLE IF NOT EXISTS conversation.xmpp_account (
  username text PRIMARY KEY CHECK (username ~ '^[a-z0-9._-]{1,64}$'),
  salt text NOT NULL,
  secret_hash text NOT NULL,
  is_guest boolean NOT NULL DEFAULT false,
  guest_secret_hash text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Senders explicitly admitted to act in a non-browser conversation binding.
-- Revoking a member or its binding takes effect immediately on the next input.
CREATE TABLE IF NOT EXISTS conversation.member (
  binding uuid NOT NULL REFERENCES conversation.binding,
  sender text NOT NULL CHECK (char_length(sender) <= 128),
  admitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  PRIMARY KEY (binding, sender)
);

-- One row per provider message. `outcome` stays `received` until the input's
-- effect commits; a duplicate message reads the recorded outcome.
CREATE TABLE IF NOT EXISTS conversation.input (
  id uuid PRIMARY KEY,
  binding uuid NOT NULL REFERENCES conversation.binding,
  message text NOT NULL CHECK (char_length(message) <= 128),
  sender text NOT NULL CHECK (char_length(sender) <= 128),
  kind text NOT NULL CHECK (kind IN ('start', 'target', 'choice', 'prompt')),
  source uuid,
  body jsonb NOT NULL,
  decision jsonb,
  outcome text NOT NULL DEFAULT 'received' CHECK (outcome IN ('received', 'resolved', 'applied', 'stale', 'refused', 'clarified')),
  notice text NOT NULL DEFAULT '',
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (binding, message)
);

-- A render owed for a committed change; `cause` is the input, or its plan step.
CREATE TABLE IF NOT EXISTS conversation.publication (
  binding uuid NOT NULL REFERENCES conversation.binding,
  cause text NOT NULL,
  frame uuid,
  PRIMARY KEY (binding, cause)
);

-- An immutable screen; targets carry the concrete command arguments.
CREATE TABLE IF NOT EXISTS conversation.frame (
  id uuid PRIMARY KEY,
  binding uuid NOT NULL REFERENCES conversation.binding,
  room uuid NOT NULL,
  revision bigint NOT NULL,
  hand integer NOT NULL,
  digest text NOT NULL,
  image bytea NOT NULL,
  description text NOT NULL,
  targets jsonb NOT NULL,
  "primary" jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Outbound parts. `sending` survives a crash only as `uncertain`: the
-- provider may have accepted it, so only an explicit resend repeats it.
-- A part with `after` waits until that part is `sent`.
CREATE TABLE IF NOT EXISTS conversation.delivery (
  id uuid PRIMARY KEY,
  binding uuid NOT NULL REFERENCES conversation.binding,
  frame uuid REFERENCES conversation.frame,
  part text NOT NULL CHECK (part IN ('image', 'controls', 'notice')),
  notice text NOT NULL DEFAULT '',
  after uuid REFERENCES conversation.delivery,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'sent', 'uncertain')),
  provider_id text,
  attempts integer NOT NULL DEFAULT 0,
  error text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS conversation_delivery_pending_idx ON conversation.delivery (binding, created_at) WHERE state <> 'sent';
CREATE UNIQUE INDEX IF NOT EXISTS conversation_delivery_provider_idx ON conversation.delivery (binding, provider_id) WHERE provider_id IS NOT NULL;
