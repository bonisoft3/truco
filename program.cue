// The machine rung of apps/truco: a pronto.#App compiled from ir.html
// (pinned below). Nobody reviews this; it must merely be checkable —
// cue vet, the ir bijection, and the emitted surface are the contract.
//
// Every entity takes the `tab` path (ir decision-01), so this program emits
// no migration, no policy, no publication and no pipeline: the whole data
// plane is the terminal's local collections.
@extern(embed)

package truco

import (
	"list"

	bayt "github.com/bonisoft3/bayt/core:bayt"
	pronto "github.com/bonisoft3/pronto"
	game "github.com/bonisoft3/truco/machines:trucomatch"
)

_designMd: _ @embed(file="DESIGN.md", type=text)

// Read here, not in the plugin: @embed resolves against the directory it is
// written in, and the catalogues are the app's own. The emitter resolves each
// localized route's slug against them and keeps only the resolved paths.
_catalogues: _ @embed(glob="messages/*.json")
_xstateEngines: _ @embed(file="services/database/sql/018_xstate_engines.sql", type=text)
_mechaEngines: _ @embed(file="services/database/sql/019_mecha_engines.sql", type=text)
// The engines since a rule takes XState's one argument; 019 keeps the bytes a
// database ran.
_ruleArgumentEngines: _ @embed(file="services/database/sql/020_rule_argument_engines.sql", type=text)
// The engines over the XState bundle that also exports transition() and
// raise(); 020 keeps the bytes a database ran.
_transitionEngines: _ @embed(file="services/database/sql/021_transition_engines.sql", type=text)
// The machines timed by XState's after, and their instances moved off the
// deadlines the ticker followed; 016 and 021 keep the bytes a database ran.
_afterTimers: _ @embed(file="services/database/sql/022_after_timers.sql", type=text)
// A reserved table may take the day clock (24 hours per move) for conversation-paced play.
_dayClock: _ @embed(file="services/database/sql/023_day_clock.sql", type=text)
// Durable conversation bindings, admitted senders, rendered frames, and outbound deliveries.
_conversation: _ @embed(file="services/database/sql/024_conversation.sql", type=text)
_strictEngines: _ @embed(file="services/database/sql/025_strict_engines.sql", type=text)
// The engines over SES 2.3.0; 025 keeps the bytes a database ran.
_sesEngines: _ @embed(file="services/database/sql/026_ses_engines.sql", type=text)
_anonPublicSelectSql: """
	DO $$ DECLARE target text; rel char; BEGIN
	  FOREACH target IN ARRAY ARRAY[
	    'lobby','challenge','room_action','truco_match_public','truco_presence_public','truco_voice_public'
	  ] LOOP
	    SELECT c.relkind INTO rel FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
	      WHERE n.nspname = 'public' AND c.relname = target;
	    IF rel IN ('r', 'p') THEN
	      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', target || '_anon_select', target);
	      EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO anon USING (true)', target || '_anon_select', target);
	    END IF;
	    IF rel IN ('r', 'p', 'v', 'm') THEN
	      EXECUTE format('GRANT SELECT ON public.%I TO anon', target);
	    END IF;
	  END LOOP;
	END $$;
	REVOKE INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public FROM anon;
	NOTIFY pgrst, 'reload schema';
	"""
// The engines that build their compartment once a connection; 026 keeps the
// bytes a database ran.
_cachedEngines: _ @embed(file="services/database/sql/027_cached_engines.sql", type=text)

code: pronto.#App & {
	state: {
		cortex: root: game.root
		mecha: reducers: {
			truco_match: {machine: game.match, rules: "machines/match.js"}
			truco_presence: {machine: game.presence, rules: "machines/presence.js"}
			truco_challenge: {machine: game.challenge, rules: "machines/challenge.js"}
			truco_voice: {machine: game.voice, rules: "machines/voice.js"}
			truco_call: {machine: game.call, rules: "machines/call.js"}
		}
		migrations: "018_xstate_engines": {operations: [{sql: {up: _xstateEngines, onComplete: true}}]}
		migrations: "019_mecha_engines": {operations: [{sql: {up: _mechaEngines, onComplete: true}}]}
		migrations: "020_rule_argument_engines": {operations: [{sql: {up: _ruleArgumentEngines, onComplete: true}}]}
		migrations: "021_transition_engines": {operations: [{sql: {up: _transitionEngines, onComplete: true}}]}
		migrations: "022_after_timers": {operations: [{sql: {up: _afterTimers, onComplete: true}}]}
		migrations: "023_day_clock": {operations: [{sql: {up: _dayClock, onComplete: true}}]}
		migrations: "024_conversation": {operations: [{sql: {up: _conversation, onComplete: true}}]}
		migrations: "025_strict_engines": {operations: [{sql: {up: _strictEngines, onComplete: true}}]}
		migrations: "026_ses_engines": {operations: [{sql: {up: _sesEngines, onComplete: true}}]}
		migrations: "20261202_anon_public_select": {operations: [{sql: {up: _anonPublicSelectSql, onComplete: true}}]}
		migrations: "027_cached_engines": {operations: [{sql: {up: _cachedEngines, onComplete: true}}]}
		rawMigrations: [
			{name: "003_rls.sql", src: "services/database/baseline/003_rls.sql"},
			// As deployed before atomic RLS DDL (#2444); live directories check its digest.
			{name: "005_create_tables.sql", src: "services/database/baseline/005_create_tables.sql"},
			{name: "006_policies.sql", src: "services/database/baseline/006_policies.sql"},
			{name: "008_publication.sql", src: "services/database/baseline/008_publication.sql"},
			{name: "016_mecha_actors.sql", src: "services/database/baseline/016_mecha_actors.sql"},
			{name: "012_lobby.sql", src: "services/database/sql/012_lobby.sql"},
			{name: "013_networked_shouts.sql", src: "services/database/sql/013_networked_shouts.sql"},
			{name: "014_retire_online_writes.sql", src: "services/database/sql/014_retire_online_writes.sql"},
			{name: "017_table_indexes.sql", src: "services/database/sql/017_table_indexes.sql"},
		]
		entities: {
			Match: {
				id: "0xd52976f85ecf72cb"
				table: "match"
				durability: "device"
				uniques: [
					{name: "uq_match_playing", cols: ["status"], where: "status=eq.playing"},
					{name: "uq_match_current", cols: ["current"], where: "current=eq.yes"},
				]
				fields: [
					{ordinal: 1, name: "id", type: "text", pk: true, cel: "this.size() <= 64"},
					{ordinal: 2, name: "variant", type: "text", cel: "this in ['paulista', 'mineiro', 'gaucho', 'truc', 'douradinha', 'douradao', 'argentino', 'uruguayo', 'paraguayo']"},
					{ordinal: 3, name: "seats", type: "text", cel: "this in ['1v1', '2v2', '2v2v2']"},
					{ordinal: 4, name: "theme", type: "text", cel: "this in ['xadrez', 'formica', 'neon', 'madeira']"},
					{ordinal: 5, name: "us_score", type: "int", cel: "this >= 0 && this <= 30"},
					{ordinal: 6, name: "them_score", type: "int", cel: "this >= 0 && this <= 30"},
					// A third pair's score. Empty at a table that seats two sides,
					// which is every table but the dourado pair.
					{ordinal: 7, name: "others_score", type: "int", required: false, cel: "this >= 0 && this <= 30"},
					{ordinal: 8, name: "stake", type: "int", cel: "this in [1, 2, 3, 4, 6, 8, 9, 10, 12]"},
					{ordinal: 9, name: "hand_no", type: "int", cel: "this >= 1"},
					{ordinal: 10, name: "status", type: "text", cel: "this in ['playing', 'over']"},
					{ordinal: 11, name: "winner", type: "text", required: false, cel: "this in ['', 'us', 'them', 'others']"},
					{ordinal: 12, name: "opponent", type: "text", cel: "this in ['nezinho', 'cida', 'tiao', 'ze', 'xiru', 'osvaldo', 'tiao_queijo', 'tabare', 'jordi', 'online']"},
					{ordinal: 13, name: "opponent_name", type: "text", cel: "this.size() > 0"},
					{ordinal: 14, name: "partner_name", type: "text", cel: "this.size() > 0"},
					// The sitting's one draw, kept. Every shuffle after it is derived
					// from this and the hand's number, so a match replays out of its
					// own rows and the table needs no randomness of its own.
					{ordinal: 15, name: "seed", type: "text", cel: "this.size() <= 12"},
					{ordinal: 16, name: "my_seat", type: "text", required: false, cel: "this in ['', 'you', 'eles1', 'parca', 'eles2', 'eles3', 'eles4']"},
					{ordinal: 17, name: "current", type: "text", cel: "this in ['yes', 'no']"},
					{ordinal: 18, name: "locale", type: "text", required: false, cel: "this in ['', 'pt-BR', 'es-AR', 'es-UY', 'es-PY', 'ca-ES']"},
					// The game on the table, truco_match's state with its seed and
					// rules, which the arena's fold plays on (machines/arena.js).
					{ordinal: 20, name: "game", type: "text", required: false},
					// The last intent a click recorded: written so the fold,
					// seated on this row, wakes to it.
					{ordinal: 21, name: "wake", type: "text", required: false, cel: "this.size() <= 96"},
					// An online opponent's handle, as they wrote it; empty for the cast,
					// whose name is opponent_name's message.
					{ordinal: 22, name: "opponent_handle", type: "text", required: false, cel: "this.size() <= 32"},
					// An online table whose last chair just filled: its first hand, before a card is laid.
					{ordinal: 24, name: "tavern_key", type: "text", required: false},
					{ordinal: 23, name: "filled", type: "text", required: false, cel: "this in ['', 'yes']"},
					{ordinal: 25, name: "us_games", type: "int", required: false, cel: "this >= 0 && this <= 2"},
					{ordinal: 26, name: "them_games", type: "int", required: false, cel: "this >= 0 && this <= 2"},
					{ordinal: 27, name: "others_games", type: "int", required: false, cel: "this >= 0 && this <= 2"},
					{ordinal: 19, name: "created_at", type: "timestamptz", required: false},
				]
			}
			Round: {
				id: "0xbf84a01ca299813e"
				table: "round"
				durability: "tab"
				uniques: [{name: "uq_round_current", cols: ["current"], where: "current=eq.yes"}]
				fields: [
					{ordinal: 1, name: "id", type: "text", pk: true, cel: "this.size() <= 64"},
					{ordinal: 2, name: "match_id", type: "text", cel: "this.size() <= 64"},
					{ordinal: 3, name: "hand_no", type: "int", cel: "this >= 1"},
					{ordinal: 4, name: "vira", type: "text", required: false, cel: "this.size() <= 4"},
					{ordinal: 5, name: "manilha", type: "text", cel: "this.size() > 0"},
					{ordinal: 6, name: "phase", type: "text", cel: "this in ['dealt', 'v1', 'v2', 'v3', 'result']"},
					{ordinal: 10, name: "ran", type: "text", required: false, cel: "this in ['', 'us', 'them', 'others']"},
					{ordinal: 11, name: "v1", type: "text", required: false, cel: "this in ['', 'us', 'them', 'others', 'tie']"},
					{ordinal: 12, name: "v2", type: "text", required: false, cel: "this in ['', 'us', 'them', 'others', 'tie']"},
					{ordinal: 13, name: "v3", type: "text", required: false, cel: "this in ['', 'us', 'them', 'others', 'tie']"},
					{ordinal: 14, name: "stake", type: "int", cel: "this in [1, 2, 3, 4, 6, 8, 9, 10, 12]"},
					{ordinal: 15, name: "result", type: "text", required: false, cel: "this in ['', 'us', 'them', 'others', 'draw', 'settled']"},
					// Who led the first rodada. Every later lead follows from the cards
					// laid, but the first is a fact about the deal and nothing in the
					// log states it.
					{ordinal: 16, name: "leader", type: "text", cel: "this in ['you', 'parca', 'eles1', 'eles2', 'eles3', 'eles4']"},
					{ordinal: 17, name: "asked", type: "text", required: false, cel: "this in ['', 'you', 'parca', 'eles1', 'eles2', 'eles3', 'eles4']"},
					{ordinal: 18, name: "raised", type: "text", required: false, cel: "this in ['', 'us', 'them', 'others']"},
					{ordinal: 19, name: "rung", type: "int", required: false, cel: "this >= 0 && this <= 12"},
					// The side one hand short of the goal, which decides whether the
					// hand is played at all — or both, and the hand is played face
					// down. Written at the deal: the score it is read off moves when
					// the hand is paid, and the felt still has to draw the hand.
					{ordinal: 20, name: "brink", type: "text", required: false, cel: "this in ['', 'us', 'them', 'both']"},
					// The second wager's slot. It is the truco slot's shape again —
					// who asked, what it is worth, how it ended — kept apart so a
					// hand can hold both at once, which is what a truco answered
					// with envido needs and a single slot cannot say.
					{ordinal: 21, name: "envido", type: "text", required: false, cel: "this in ['', 'called', 'scored', 'ran', 'flor']"},
					{ordinal: 22, name: "envido_asked", type: "text", required: false, cel: "this in ['', 'you', 'parca', 'eles1', 'eles2', 'eles3', 'eles4']"},
					{ordinal: 23, name: "envido_rung", type: "int", required: false, cel: "this >= 0 && this <= 30"},
					{ordinal: 24, name: "envido_calls", type: "text", required: false, cel: "this.size() <= 40"},
					{ordinal: 25, name: "envido_us", type: "int", required: false, cel: "this >= 0 && this <= 33"},
					{ordinal: 26, name: "envido_them", type: "int", required: false, cel: "this >= 0 && this <= 33"},
					{ordinal: 27, name: "envido_result", type: "text", required: false, cel: "this in ['', 'us', 'them', 'others']"},
					{ordinal: 28, name: "said", type: "text", required: false, cel: "this.size() <= 60"},
					{ordinal: 29, name: "shout_state", type: "text", required: false, cel: "this in ['', 'live', 'gone']"},
					{ordinal: 30, name: "shout_word", type: "text", required: false, cel: "this.size() <= 60"},
					{ordinal: 31, name: "shout_from", type: "text", required: false, cel: "this.size() <= 16"},
					{ordinal: 32, name: "shout_kind", type: "text", required: false, cel: "this in ['', 'call', 'accept', 'run', 'win', 'close', 'quick']"},
					{ordinal: 33, name: "shout_t", type: "text", required: false, cel: "this.size() <= 16"},
					{ordinal: 34, name: "shout_done", type: "text", required: false, cel: "this in ['', 'yes', 'no']"},
					{ordinal: 36, name: "oculta", type: "text", required: false, cel: "this in ['', 'yes', 'no']"},
					{ordinal: 37, name: "turn_seat", type: "text", required: false, cel: "this in ['', 'you', 'parca', 'eles1', 'eles2', 'eles3', 'eles4']"},
					{ordinal: 38, name: "shout_seat", type: "text", required: false, cel: "this in ['', 'you', 'parca', 'eles1', 'eles2', 'eles3', 'eles4']"},
					{ordinal: 41, name: "current", type: "text", cel: "this in ['yes', 'no']"},
					{ordinal: 42, name: "created_at", type: "timestamptz", required: false},
					{ordinal: 43, name: "felt_phase", type: "text", required: false},
					{ordinal: 44, name: "truco_label", type: "text", required: false},
					{ordinal: 45, name: "truco_title", type: "text", required: false},
					{ordinal: 46, name: "truco_blocked", type: "text", required: false},
					{ordinal: 47, name: "raise_label", type: "text", required: false},
					{ordinal: 48, name: "raise_blocked", type: "text", required: false},
					{ordinal: 49, name: "next_rung", type: "text", required: false},
					{ordinal: 51, name: "name_handle", type: "text", required: false},
					{ordinal: 52, name: "worth", type: "text", required: false},
					{ordinal: 53, name: "opponent_name", type: "text", required: false},
					{ordinal: 54, name: "opponent_handle", type: "text", required: false},
					{ordinal: 55, name: "opponent", type: "text", required: false},
					{ordinal: 56, name: "dialogue_key", type: "text", required: false},
					{ordinal: 57, name: "dialogue_state", type: "text", required: false},
					{ordinal: 58, name: "player_shout_state", type: "text", required: false},
					{ordinal: 59, name: "over_key", type: "text", required: false},
					{ordinal: 60, name: "tell", type: "text", required: false},
					{ordinal: 61, name: "said_t", type: "text", required: false},
					{ordinal: 62, name: "raise_hint", type: "text", required: false},
					{ordinal: 63, name: "shout_anim", type: "text", required: false, cel: "this in ['1', '2']"},
					{ordinal: 7, name: "truco_state", type: "text", retired: true},
					{ordinal: 8, name: "envido_state", type: "text", retired: true},
					{ordinal: 9, name: "trick_state", type: "text", retired: true},
					{ordinal: 35, name: "last_remote_shout", type: "text", retired: true},
					{ordinal: 39, name: "ui_deadline", type: "timestamptz", retired: true},
					{ordinal: 40, name: "backend_deadline", type: "timestamptz", retired: true},
					{ordinal: 50, name: "name_key", type: "text", retired: true},
				]
				// A table turns a card up, or names its trumps in the rules, or
				// has none at all; no table does two of those. The two columns are
				// the same fact twice, and the round is where they can be held to
				// it — the variant that decides which lives on the match. A named
				// or empty set is a turn-up nobody lays, so the vira stays blank
				// for both and the manilha column says which of the two it was.
				// An envido owes an answer exactly while it is called, and names a
				// side exactly once it is over, however it ended.
				invariant: {cel: "(this.vira == '') == (this.manilha == 'fixas' || this.manilha == 'nenhuma') && (this.envido == 'called') == (this.envido_asked != '') && (this.envido == 'scored' || this.envido == 'ran' || this.envido == 'flor') == (this.envido_result != '')"}
			}
			Play: {
				id: "0xef4fd8a8a54ad06a"
				table:      "play"
				durability: "tab"
				fields: [
					{ordinal: 1, name: "id", type: "text", pk: true, cel: "this.size() <= 64"},
					{ordinal: 2, name: "round_id", type: "text", cel: "this.size() <= 64"},
					{ordinal: 3, name: "vaza", type: "int", cel: "this >= 1 && this <= 3"},
					{ordinal: 4, name: "seat", type: "text", cel: "this in ['you', 'parca', 'eles1', 'eles2', 'eles3', 'eles4']"},
					{ordinal: 5, name: "kind", type: "text", cel: "this in ['card', 'truco', 'accept', 'run', 'envido', 'envido_real', 'envido_falta', 'envido_take', 'envido_run', 'envido_count', 'envido_good', 'flor', 'brink_play']"},
					// The number a seat says out loud. The envido is played by
					// announcing it and not by showing cards, so the log carries the
					// word said and this carries the figure.
					{ordinal: 6, name: "count", type: "text", required: false, cel: "this.size() <= 2"},
					{ordinal: 7, name: "card", type: "text", required: false, cel: "this.size() <= 4"},
					{ordinal: 8, name: "power", type: "int", cel: "this >= 0 && this <= 100"},
					{ordinal: 9, name: "said", type: "text", required: false, cel: "this.size() <= 24"},
					{ordinal: 10, name: "from_slot", type: "int", required: false, cel: "this >= 0 && this <= 2"},
					// What the card on the felt renders with, for the same reason a
					// held card carries it: a template binds fields and cannot
					// compute one from another. A row that is not a card carries none
					// of it.
					{ordinal: 11, name: "rank", type: "text", required: false, cel: "this.size() <= 2"},
					{ordinal: 12, name: "suit", type: "text", required: false, cel: "this in ['', '♠', '♥', '♦', '♣']"},
					{ordinal: 13, name: "face", type: "text", required: false, cel: "this.size() <= 2"},
					{ordinal: 14, name: "manilha", type: "text", required: false, cel: "this in ['', 'yes', 'no']"},
					{ordinal: 15, name: "lie", type: "int", required: false, cel: "this >= -7 && this <= 7"},
					{ordinal: 16, name: "win", type: "text", required: false, cel: "this in ['', 'yes']"},
					{ordinal: 17, name: "display_seat", type: "text", required: false, cel: "this in ['', 'you', 'parca', 'eles1', 'eles2', 'eles3', 'eles4']"},
					// Its place in the round's log. The table writes rows from a
					// compartment, which has no clock to stamp them with, and an
					// order the app derives replays identically besides.
					{ordinal: 18, name: "seq", type: "text", cel: "this.size() == 2"},
				]
			}
			Held: {
				id: "0x8a03fd00311a2c7f"
				table: "held"
				durability: "tab"
				fields: [
					{ordinal: 1, name: "id", type: "text", pk: true, cel: "this.size() <= 64"},
					{ordinal: 2, name: "round_id", type: "text", cel: "this.size() <= 64"},
					{ordinal: 3, name: "seat", type: "text", cel: "this in ['you', 'parca', 'eles1', 'eles2', 'eles3', 'eles4']"},
					{ordinal: 4, name: "card", type: "text", cel: "this.size() <= 4 || this == 'back'"},
					{ordinal: 5, name: "rank", type: "text", required: false, cel: "this.size() <= 2"},
					{ordinal: 6, name: "suit", type: "text", required: false, cel: "this in ['', '♠', '♥', '♦', '♣']"},
					{ordinal: 7, name: "face", type: "text", required: false, cel: "this.size() <= 2"},
					{ordinal: 8, name: "power", type: "int", required: false, cel: "this >= 0 && this <= 100"},
					{ordinal: 9, name: "manilha", type: "text", required: false, cel: "this in ['', 'yes', 'no']"},
					{ordinal: 10, name: "slot", type: "int", cel: "this >= 0 && this <= 2"},
					{ordinal: 11, name: "blocked", type: "text", required: false, cel: "this in ['', 'disabled']"},
					{ordinal: 12, name: "display_seat", type: "text", required: false, cel: "this in ['', 'you', 'eles1', 'parca', 'eles2', 'eles3', 'eles4']"},
					{ordinal: 13, name: "current", type: "text", cel: "this in ['yes', 'no']"},
					{ordinal: 14, name: "created_at", type: "timestamptz"},
				]
			}
			// What a click asks of the arena's fold, named by the game and the
			// revision it was made at; the fold consumes it.
			Intent: {
				id: "0xf0257432a3728c79"
				table:      "intent"
				durability: "tab"
				fields: [
					{ordinal: 1, name: "id", type: "text", pk: true, cel: "this.size() <= 96"},
					{ordinal: 2, name: "game", type: "text", cel: "this.size() <= 16"},
					{ordinal: 3, name: "revision", type: "int", cel: "this >= 0"},
					{ordinal: 4, name: "kind", type: "text", cel: "this in ['play', 'raise', 'accept', 'fold', 'envido', 'envido_real', 'envido_falta', 'envido_take', 'envido_run', 'flor', 'next', 'resign', 'again', 'encobrir', 'shout_chama', 'shout_manda', 'shout_desce', 'shout_chorou']"},
					{ordinal: 5, name: "slot", type: "int", required: false, cel: "this >= 0 && this <= 2"},
				]
			}
			// This tab's place in the bar: its presence lease, drawn once, who you
			// are among the players, and what the lobby fold last had to say.
			LobbyTab: {
				id: "0x9508167b0300280e"
				table:      "lobby_tab"
				durability: "tab"
				fields: [
					{ordinal: 1, name: "id", type: "text", pk: true, cel: "this == 'the'"},
					{ordinal: 2, name: "lease", type: "text", cel: "this.size() <= 36"},
					{ordinal: 3, name: "me", type: "text", required: false, cel: "this.size() <= 36"},
					// A message key: what the lobby fold last had to say.
					{ordinal: 4, name: "note", type: "text", required: false, cel: "this.size() <= 40"},
					// A table code typed in the bar, or a listed table's room: the arena
					// asks to join it, then clears it.
					{ordinal: 5, name: "join", type: "text", required: false, cel: "this.size() <= 40"},
					// Whether the bar shows you in the round: what you last asked for
					// until the cluster answers, then what it holds. The switch and every
					// mark of it read this, so a click shows at once.
					{ordinal: 6, name: "shown", type: "text", required: false, cel: "this in ['', 'show', 'hide']"},
					// The code of the table waiting for you, spelled by the arena from its room.
					{ordinal: 7, name: "code", type: "text", required: false, cel: "this.size() <= 40"},
					// The table the bar opens next: its seating, the arena's own until you pick another.
					{ordinal: 8, name: "format", type: "text", required: false, cel: "this in ['1v1', '2v2', '2v2v2']"},
					// Whether it is kept off the bar's list of tables with a free chair.
					{ordinal: 9, name: "reserved", type: "text", required: false, cel: "this in ['false', 'true']"},
					// The free chair of your waiting table a call from the roda fills.
					{ordinal: 10, name: "chair", type: "text", required: false, cel: "this in ['', 'a', 'b', 'c', 'd', 'e', 'f']"},
					// The call you last made, the join a call you answered asked for, or the
					// table you opened, until the cluster answers it.
					{ordinal: 11, name: "call", type: "text", required: false, cel: "this.size() <= 48"},
				]
			}
			// Retired with the online table's own screen: an online match is drawn
			// in the arena, from the match rows themselves. An entity is never
			// removed, so its id and places stay.
			// The chairs of your table while it waits, as the bar draws them from
			// where you sit (machines/lobby.js): who is in each, and whose pair it is.
			Chair: {
				id:         "0xc3359028234fc245"
				table:      "chair"
				durability: "tab"
				fields: [
					{ordinal: 1, name: "id", type: "text", pk: true, cel: "this in ['a', 'b', 'c', 'd', 'e', 'f']"},
					{ordinal: 2, name: "at", type: "text", cel: "this in ['you', 'parca', 'eles1', 'eles2', 'eles3', 'eles4']"},
					{ordinal: 3, name: "team", type: "text", cel: "this in ['nos', 'eles', 'outros']"},
					{ordinal: 4, name: "state", type: "text", cel: "this in ['you', 'taken', 'called', 'free']"},
					{ordinal: 5, name: "name", type: "text", required: false, cel: "this.size() <= 32"},
					{ordinal: 6, name: "picked", type: "text", required: false, cel: "this in ['', 'yes']"},
					// A free chair a call may fill yet: once your voice sits at the table.
					{ordinal: 8, name: "callable", type: "text", required: false, cel: "this in ['', 'yes']"},
					// The table's talk, which the bar's voices are woken by.
					{ordinal: 7, name: "talk", type: "text", cel: "this.size() <= 16"},
				]
			}
			// A table on the bar waiting for players, with the name of who opened it.
			ListedTable: {
				id:         "0xebac2f35581d06ae"
				table:      "listed_table"
				durability: "tab"
				fields: [
					{ordinal: 1, name: "id", type: "text", pk: true, cel: "this.size() == 36"},
					{ordinal: 2, name: "host", type: "text", required: false, cel: "this.size() <= 32"},
					// The message key that names its rules (variant_<name>_short).
					{ordinal: 3, name: "rules", type: "text", cel: "this.size() <= 32"},
					{ordinal: 4, name: "seating", type: "text", cel: "this in ['1v1', '2v2', '2v2v2']"},
					{ordinal: 5, name: "missing", type: "int", cel: "this >= 1 && this <= 5"},
					{ordinal: 6, name: "seated", type: "text", cel: "this.size() <= 12"},
					{ordinal: 7, name: "talk", type: "text", cel: "this.size() <= 16"},
				]
			}
			OnlineView: {
				id: "0x9aa9daec2ff92f99"
				table:      "online_view"
				durability: "tab"
				fields: [
					{ordinal: 1, name: "id", type: "text", pk: true, cel: "this.size() <= 36"},
					{ordinal: 2, name: "room", type: "text", retired: true},
					{ordinal: 3, name: "covered", type: "text", retired: true},
					{ordinal: 4, name: "status", type: "text", retired: true},
					{ordinal: 5, name: "bare", type: "text", retired: true},
					{ordinal: 6, name: "seated", type: "int", retired: true},
					{ordinal: 7, name: "places", type: "int", retired: true},
					{ordinal: 8, name: "place", type: "int", retired: true},
					{ordinal: 9, name: "team", type: "text", retired: true},
					{ordinal: 10, name: "my_place", type: "int", retired: true},
					{ordinal: 11, name: "mine", type: "text", retired: true},
					{ordinal: 12, name: "three", type: "text", retired: true},
					{ordinal: 13, name: "a", type: "text", retired: true},
					{ordinal: 14, name: "b", type: "text", retired: true},
					{ordinal: 15, name: "c", type: "text", retired: true},
					{ordinal: 16, name: "hand_no", type: "text", retired: true},
					{ordinal: 17, name: "goal", type: "int", retired: true},
					{ordinal: 18, name: "stake", type: "text", retired: true},
					{ordinal: 19, name: "variant", type: "text", retired: true},
					{ordinal: 20, name: "vira", type: "text", retired: true},
					{ordinal: 21, name: "error", type: "text", retired: true},
					{ordinal: 22, name: "vira_rank", type: "text", retired: true},
					{ordinal: 23, name: "vira_suit", type: "text", retired: true},
				]
			}
			// Retired with OnlineView.
			OnlineItem: {
				id: "0x880030777488c9c9"
				table:      "online_item"
				durability: "tab"
				fields: [
					{ordinal: 1, name: "id", type: "text", pk: true, cel: "this.size() <= 64"},
					{ordinal: 2, name: "room", type: "text", retired: true},
					{ordinal: 3, name: "kind", type: "text", retired: true},
					{ordinal: 4, name: "key", type: "text", retired: true},
					{ordinal: 5, name: "n", type: "int", retired: true},
					{ordinal: 6, name: "place", type: "int", retired: true},
					{ordinal: 7, name: "team", type: "text", retired: true},
					{ordinal: 8, name: "count", type: "int", retired: true},
					{ordinal: 9, name: "card", type: "text", retired: true},
					{ordinal: 10, name: "turn", type: "text", retired: true},
					{ordinal: 11, name: "win", type: "text", retired: true},
					{ordinal: 12, name: "rank", type: "text", retired: true},
					{ordinal: 13, name: "suit", type: "text", retired: true},
					{ordinal: 14, name: "face", type: "text", retired: true},
				]
			}
			// The name the table calls you by. A row on the device rather than
			// browser storage, so a replay of the store shows the name it held.
			Player: {
				id: "0xbf622bf2877be5e1"
				table:      "player"
				durability: "device"
				fields: [
					{ordinal: 1, name: "id", type: "text", pk: true, cel: "this == 'you'"},
					{ordinal: 2, name: "handle", type: "text", cel: "this.size() <= 20"},
				]
			}
			AppUser: {
				id: "0x87dfc52192b0bed2"
				table:      "app_user"
				durability: "live"
				access: {scope: "internal"}
				fields: [
					{ordinal: 1, name: "id", type: "uuid", pk: true},
					{ordinal: 2, name: "handle", type: "text", unique: true},
				]
			}
			Lobby: {
				id: "0xb747b4f38713de3a"
				table:      "lobby"
				durability: "live"
				access: {scope: "public"}
				fields: [
					{ordinal: 1, name: "id", type: "text", pk: true, cel: "this.size() <= 64"},
					{ordinal: 2, name: "handle", type: "text", cel: "this.size() > 0 && this.size() <= 40"},
					{ordinal: 3, name: "room_seed", type: "text", cel: "this.size() <= 64"},
					{ordinal: 4, name: "variant", type: "text", required: false, cel: "this in ['paulista', 'mineiro', 'gaucho', 'truc', 'douradinha', 'douradao', 'argentino', 'uruguayo', 'paraguayo']"},
					{ordinal: 5, name: "seats", type: "text", required: false, cel: "this in ['1v1', '2v2', '2v2v2']"},
					{ordinal: 6, name: "status", type: "text", cel: "this in ['waiting', 'playing']"},
					{ordinal: 7, name: "updated_at", type: "timestamptz", required: false},
				]
			}
			Challenge: {
				id: "0xd5c31f118f7fd374"
				table:      "challenge"
				durability: "live"
				access: {scope: "public"}
				fields: [
					{ordinal: 1, name: "id", type: "text", pk: true, cel: "this.size() <= 64"},
					{ordinal: 2, name: "challenger_id", type: "text", cel: "this.size() <= 64"},
					{ordinal: 3, name: "challenger_name", type: "text", cel: "this.size() > 0 && this.size() <= 40"},
					{ordinal: 4, name: "target_id", type: "text", cel: "this.size() <= 64"},
					{ordinal: 5, name: "seed", type: "text", cel: "this.size() <= 64"},
					{ordinal: 6, name: "variant", type: "text", cel: "this in ['paulista', 'mineiro', 'gaucho', 'truc', 'douradinha', 'douradao', 'argentino', 'uruguayo', 'paraguayo']"},
					{ordinal: 7, name: "status", type: "text", cel: "this in ['pending', 'accepted', 'declined', 'expired']"},
					{ordinal: 8, name: "created_at", type: "timestamptz", required: false},
				]
			}
			RoomAction: {
				id: "0x90978f86a2a391ed"
				table:      "room_action"
				durability: "live"
				access: {scope: "public"}
				fields: [
					{ordinal: 1, name: "id", type: "text", pk: true, cel: "this.size() <= 64"},
					{ordinal: 2, name: "room_seed", type: "text", cel: "this.size() <= 64"},
					{ordinal: 3, name: "player_id", type: "text", cel: "this.size() <= 64"},
					{ordinal: 4, name: "action", type: "text", cel: "this in ['play_card', 'truco', 'accept', 'run', 'touch_card', 'resign', 'shout']"},
					{ordinal: 5, name: "card", type: "text", required: false, cel: "this.size() <= 4"},
					{ordinal: 6, name: "slot", type: "int", required: false, cel: "this >= 0 && this <= 12"},
					{ordinal: 7, name: "created_at", type: "timestamptz", required: false},
				]
			}
		}
		// No pipeline: a tab entity has no table to publish (ir decision-04).
		pipelines: {}
	}

	capabilities: {
		auth: {
			required: false
			service:  "/auth"
		}
		blobs:  false
		raster: true
		ai: text: ["cheap"]
		hatches: {
			conversation: {
				kind: "container"
				note: "Conversation surface over Truco's match surface, serving the browser host and authenticated channel API."
				edge: {
					src:     "conversation/dist/edge.js"
					route:   "/conversation"
					secrets: ["CONVERSATION_CHANNEL_TOKEN"]
				}
				door: {
					route: "/conversation"
					port:  8767
				}
			}
			whatsapp: {
				kind: "container"
				note: "Personal WhatsApp (whatsmeow) multi-session pool worker with SQLite session store and in-app QR pairing."
				edge: {
					kind:         "container"
					route:        "/whatsapp"
					port:         8772
					instanceType: "basic"
					sleepAfter:   "65m"
					internet:     true
					vars: {
						WHATSAPP_MAX_TABLES:  "10"
						WHATSAPP_SESSION_TTL: "1h"
					}
					secrets: ["CONVERSATION_CHANNEL_TOKEN"]
				}
				door: {
					route: "/whatsapp"
					port:  8772
				}
			}
		}

		vendored: {}
	}

	surface: {
		screens: {
			arena: {
				title: "Mesa"
				route: "/"
				label:  "nav_table"
				strip:  false
				markup: _arenaMarkup
				forms: [
					{
						id:     "handle"
						entity: "Player"
						action: "upsert"
						flow:   "name-yourself"
						fields: [
							{name: "id", control: "hidden", value: "you"},
							{name: "handle", control: "text", maxLength: 20},
						]
					},
					{
						id:     "join-table"
						entity: "LobbyTab"
						action: "upsert"
						fields: [
							{name: "id", control: "hidden", value: "the"},
							{name: "join", control: "text", required: true, maxLength: 40},
						]
					},
				]
				states: ["loading", "empty", "populated", "raised", "resolved", "match-over", "picking", "populated-dark", "raised-dark", "network-error"]
				// The table is dealt on arrival, so a held instance would show a
				// hand that no longer exists (ir decision-12).
				keep: 0
				// The reader's own game, dealt in the browser: rendered on request,
				// the renderer dealt every reader one hand of its own, shown until
				// theirs replaced it.
				ssr: "spa"
				files: {
					shared: ["shell/shared/table.css", "shell/shared/lobby.css"]
					renderers: ["shell/renderers/initial.js", "shell/renderers/uppercase.js"]
				}
			}
			regras: {
				title: "Regras"
				route: "/regras"
				// The one page of content beside a game in progress: addressable
				// in every locale, and written as a document per locale at build
				// so a crawler reads the rules rather than an empty shell.
				slug:      "route_rules"
				prerender: true
				// Reached from the table, not from a strip above it: with one
				// place to start, a nav bar is chrome the room does not need.
				strip: false
				forms: []
				states: ["populated", "populated-dark"]
				files: {
					shared: ["shell/shared/table.css"]
				}
			}
		}

		// The app's Jessie is closevaza, declared with the screen that wakes it
		// (ir decision-30). This map registers a handler against an ir object
		// of its own, which the fold does not have: it is the rodada rule the
		// table already states, not a decision in its own right.
		handlers: {}

		design: (pronto.#DesignMd & {text: _designMd}).design

		flows: {
			"new-match": {of: "arena", entity: "Match", action: "create"}
			"deal-hand": {of: "arena", entity: "Round", action: "create"}
			"deal-held": {of: "arena", entity: "Held", action: "create"}
			"block-held": {of: "arena", entity: "Held", action: "update"}
			"spend-held": {of: "arena", entity: "Held", action: "update"}
			"play-card": {of: "arena", entity: "Play", action: "create"}
			"call-truco": {of: "arena", entity: "Play", action: "create"}
			"answer-accept": {of: "arena", entity: "Play", action: "create"}
			"answer-run": {of: "arena", entity: "Play", action: "create"}
			"score-hand": {of: "arena", entity: "Match", action: "update"}
			"pick-variant": {of: "arena", entity: "Match", action: "update"}
			"pick-seats": {of: "arena", entity: "Match", action: "update"}
			"pick-theme": {of: "arena", entity: "Match", action: "update"}
			"name-yourself": {of: "arena", entity: "Player", action: "upsert"}
		}
	}

	meta: {
		name:        "truco"
		domain:      "truco.bonisoft3.com"
		description: "Uma arena de truco — placar, mãos, viras e apostas, rodada a rodada."
		ir: {sha256: "d81fc153d7eda05d50c9f82eadcfb0ccb9ba4a3e39e7e150c9a6c7072ffadac7"}
		cloudflare: workersPaid: true
		targets: ["pages", "cloudflare", "docker", "k8s"]
		// The local stack on kind, whose gateway serves <name>.localhost.
		deployments: k8s: {target: "k8s", tier: "production", domain: "truco.localhost", name: "truco"}
		i18n: {
			default: "pt-BR"
			// One truco-playing country each, not a language list: an Argentine,
			// a Uruguayan and a Paraguayan reader share a base language but not
			// a country, and the picker (arena.cue, .country-picker) carries the
			// country, never the language alone. No country plays truco in
			// English, so none is offered.
			//
			// Declaration order is a decision, not housekeeping: a reader whose
			// Accept-Language is the bare "es" negotiates (fragment.js
			// negotiateLocale) to the FIRST declared tag sharing that base
			// language, and the country carrying that answer wants to be the
			// most defensible one — Argentina, truco's other home country
			// besides Brazil.
			locales: {
				"pt-BR": path: "pt-br"
				"es-AR": path: "ar"
				"es-UY": path: "uy"
				"es-PY": path: "py"
				// Truc is Catalonia's and Valencia's game, so the country that
				// plays it reads it in Catalan; were a Spanish-language variant
				// dealt there too, the language would follow the variant.
				"ca-ES": path: "ca"
			}
			catalogues: _catalogues
		}
		decisions: {
			"decision-01": {}
			"decision-02": {}
			"decision-03": {}
			"decision-04": {}
			"decision-05": {}
			"decision-06": {}
			"decision-07": {}
			"decision-08": {}
			"decision-09": {}
			"decision-10": {}
			"decision-11": {}
			"decision-12": {}
			"decision-13": {}
			"decision-14": {}
			"decision-15": {}
			"decision-16": {}
			"decision-18": {}
			"decision-19": {}
			"decision-20": {}
			"decision-21": {}
			"decision-22": {}
			"decision-23": {}
			"decision-24": {}
			"decision-25": {}
			"decision-26": {}
			"decision-27": {}
			"decision-28": {}
			"decision-29": {}
			"decision-32": {}
			"decision-31": {}
			"decision-30": {}
			"decision-17": {}
			"decision-33": {}
			"decision-34": {}
			"decision-35": {}
			"decision-36": {}
			"decision-37": {}
		}
		tests: {
			"test-deal-shuffle": {
				of: "Round"
				says:  "a deal takes forty distinct cards, three to each seat and one vira, and two deals differ"
				given: {deck: 40, seats: 2, hand: 3}
				when:  "deal"
				then:  "output.deck == 40 && output.hands.all(h, h == input.hand) && output.dealtDistinct && output.first != output.second"
			}
			"test-paulista-manilha": {
				of: "Round"
				says:  "the paulista manilha is the rank after the vira, and the order wraps from 3 to 4"
				given: {vira: "7", wrapVira: "3"}
				when:  "resolve manilha"
				then:  "output.manilha == \"Q\" && output.wrapManilha == \"4\""
			}
			"test-mineiro-manilha": {
				of: "Round"
				says:  "the mineiro manilhas are fixed whatever the vira shows"
				given: {vira: "7♦", variant: "mineiro"}
				when:  "resolve manilha"
				then:  "output.manilhas == [\"4♣\", \"7♥\", \"A♠\", \"7♦\"] && output.manilha == \"fixas\""
			}
			"test-gaucho-river": {
				of: "Match"
				says:  "gaucho deals the river's game in Portuguese: no turn-up, fixed manilhas, truco/retruco/vale quatro, envido and flor, and a race of two voltas"
				given: {variant: "gaucho"}
				when:  "price the table"
				then:  "output.vira == \"\" && output.manilha == \"fixas\" && output.rungs == [1, 2, 3, 4] && output.envido == true && output.flor == true && output.goal == [18, 24]"
			}
			"test-envido-count": {
				of: "Round"
				says:  "the envido counts two cards of one suit as twenty and both their pips, otherwise the best single card, and a tie goes to the mano"
				given: {suited: ["7♠", "6♠", "K♦"], unsuited: ["7♦", "5♥", "4♣"], faces: ["K♠", "J♥", "Q♦"]}
				when:  "count envido"
				then:  "output.suited == 33 && output.unsuited == 7 && output.faces == 0 && output.tieGoesTo == \"mano\""
			}
			"test-envido-ladder": {
				of: "Round"
				says:  "the envido ladder adds two and then three, a falta is what the leading side still has to run, and refusing pays what the chain was worth before the call refused"
				given: {envido: 2, real: 3, goal: 30, leading: 0}
				when:  "price the chain"
				then:  "output.envido == 2 && output.envidoThenReal == 5 && output.falta == 30 && output.refuseFirst == 1 && output.refuseReal == 2"
			}
			"test-flor-cancels": {
				of: "Round"
				says:  "a flor is three cards of one suit, pays three where the table deals it, and takes the envido off the hand asked for or not"
				given: {suited: 3, pays: 3}
				when:  "declare flor"
				then:  "output.pays == input.pays && output.envidoGone == true && output.dealtWhere == [\"uruguayo\", \"paraguayo\"]"
			}
			"test-mao-de-dez": {
				of: "Round"
				says:  "a side one hand short of the goal plays the hand for the brink's worth or runs for the first rung, calls no truco in it, and both sides there play it face down"
				given: {mineiro: [10, 4, 2], paulista: [11, 3, 1]}
				when:  "deal at the brink"
				then:  "output.mineiro == input.mineiro && output.paulista == input.paulista && output.trucoInBrink == false && output.ferroWorth == output.firstRung && output.online == false"
			}
			"test-envido-pays-now": {
				of: "Round"
				says:  "the envido is settled inside the first rodada and pays at once, whoever goes on to win the hand"
				given: {vaza: 1, taken: 2, refused: 1}
				when:  "settle envido"
				then:  "output.paidBeforeHandEnds == true && output.taken == input.taken && output.refused == input.refused && output.showsCountsOnlyWhenTaken == true"
			}
			"test-manilha-order": {
				of: "Play"
				says:  "the manilhas run in the order their table names them, in one strictly descending run above every plain card"
				given: {zap: "4♣", copas: "7♥", espadilha: "A♠", ouros: "7♦", plain: "3♣"}
				when:  "compare power"
				then:  "output.zap > output.copas && output.copas > output.espadilha && output.espadilha > output.ouros && output.ouros > output.highestPlain"
			}
			"test-shared-suit-order": {
				of: "Play"
				says:  "two manilhas of one suit are ordered by the table's list, not by the suit they share"
				given: {variant: "argentino", espadilha: "A♠", bastilha: "A♣", sete: "7♠", ouros: "7♦"}
				when:  "compare power"
				then:  "output.espadilha > output.bastilha && output.bastilha > output.sete && output.sete > output.ouros"
			}
			"test-no-manilha": {
				of: "Round"
				says:  "a table naming no manilhas turns nothing up and ranks every card on the rank it shows"
				given: {manilhas: []}
				when:  "resolve manilha"
				then:  "output.vira == \"\" && output.manilha == \"nenhuma\" && output.powers == output.ranks"
			}
			"test-card-order": {
				of: "Play"
				says:  "outside the manilhas power follows the rank order and ignores the suit"
				given: {ranks: ["4", "5", "6", "7", "Q", "J", "K", "A", "2", "3"]}
				when:  "compare power"
				then:  "output.powers == input.ranks && output.sameRankDifferentSuits.all(p, p == output.sameRankDifferentSuits[0])"
			}
			"test-house-answers": {
				of: "arena"
				says:  "the house plays its lowest winning card when it can win, and its lowest card when it cannot"
				given: {led: {power: 5}, hand: [{power: 3}, {power: 7}, {power: 9}], hopeless: [{power: 1}, {power: 2}]}
				when:  "answer"
				then:  "output.winning.power == 7 && output.losing.power == 1"
			}
			"test-vaza-winner": {
				of: "Round"
				says:  "the strongest card on the mat takes the vaza, and the card played leaves the hand"
				given: {mat: [{side: "us", power: 8}, {side: "them", power: 12}], handSize: 3}
				when:  "resolve vaza"
				then:  "output.winner == \"them\" && output.handSize == input.handSize - 1"
			}
			"test-vaza-tie": {
				of: "Round"
				says:  "equal power ties the vaza, and the three tie branches decide the hand as the table states"
				given: {v1: "tie", v2: "them", firstThenTie: {v1: "us", v2: "tie"}, allTied: true}
				when:  "resolve hand"
				then:  "output.tiedFirst == \"them\" && output.tiedSecond == \"us\" && output.allTied == \"draw\" && output.points == 0"
			}
			"test-hand-winner": {
				of: "Round"
				says:  "the first side with two vazas takes the hand at the stake standing, and the third is not played"
				given: {v1: "us", v2: "us", stake: 3}
				when:  "resolve hand"
				then:  "output.result == \"us\" && output.points == input.stake && output.vazasPlayed == 2"
			}
			"test-phase-spine": {
				of: "Round"
				says:  "the phase advances with the play and never skips a node"
				given: {phase: "v2"}
				when:  "render the spine"
				then:  "output.phases == [\"dealt\", \"v1\", \"v2\", \"v3\", \"result\"] && output.lit == input.phase"
			}
			"test-truco-ladder": {
				of: "Match"
				says:  "the ladder is the variant's: two Brazilian variants and the Catalan one stop at twelve, the Rio de la Plata family plays to thirty on a four-rung ladder, and gaucho climbs that ladder to a race of two voltas"
				given: {paulista: "paulista", mineiro: "mineiro", gaucho: "gaucho", truc: "truc", argentino: "argentino", uruguayo: "uruguayo", paraguayo: "paraguayo"}
				when:  "climb"
				then:  "output.paulista == [1, 3, 6, 9, 12] && output.mineiro == [2, 4, 8, 10, 12] && output.gaucho == output.argentino && output.truc == [1, 2, 3] && output.argentino == [1, 2, 3, 4] && output.uruguayo == output.argentino && output.paraguayo == output.argentino && output.callableAtTwelve == false && output.gameLengthBrazilian == 12 && output.gameLengthRioplatense == 30 && output.gameLengthGaucho == [18, 24]"
			}
			"test-run-scores": {
				of: "Match"
				says:  "running pays what the hand was worth before the refused raise, and the hand ends at once"
				given: {them_score: 4, stakeBeforeRaise: 1, raisedTo: 3}
				when:  "run"
				then:  "output.them_score == input.them_score + input.stakeBeforeRaise && output.result == \"them\""
			}
			"test-stake-badge": {
				of: "arena"
				says:  "the badge reads the stake in force and is hot exactly while the hand is raised"
				given: {match: {stake: 3}, quiet: {stake: 1}}
				when:  "render"
				then:  "output.badge == input.match.stake && output.pulsing == (input.match.stake > 1) && output.quietPulsing == false"
			}
			"test-match-to-twelve": {
				of: "Match"
				says:  "a hand's points land on the winning side, the match closes at twelve, and no score passes it"
				given: {us_score: 9, stake: 3}
				when:  "score"
				then:  "output.us_score == input.us_score + input.stake && output.status == \"over\" && output.winner == \"us\" && output.us_score <= 12 && output.them_score <= 12"
			}
			"test-next-hand": {
				of: "Round"
				says:  "a resolved hand is followed by a fresh one, stake back at one"
				given: {hand_no: 3, stake: 6}
				when:  "deal the next"
				then:  "output.hand_no == input.hand_no + 1 && output.stake == 1 && output.phase == \"dealt\""
			}
			"test-seat-modes": {
				of: "Match"
				says:  "1v1 seats two and 2v2 seats four, and a vaza the partner takes is your side's"
				given: {strongest: {seat: "parca"}}
				when:  "reseat and resolve"
				then:  "output.seats1v1 == [\"you\", \"eles1\"] && output.seats2v2 == [\"you\", \"eles1\", \"parca\", \"eles2\"] && output.winnerSide == \"us\""
			}
			"test-variant-switch": {
				of: "Match"
				says:  "switching variant restarts the match rather than changing the rules mid-hand"
				given: {variant: "paulista", us_score: 6, them_score: 4}
				when:  "pick mineiro"
				then:  "output.variant == \"mineiro\" && output.us_score == 0 && output.them_score == 0 && output.hand_no == 1"
			}
			"test-theme-persists": {
				of: "Match"
				says:  "the felt is a stored field, so it survives leaving the table and coming back"
				given: {theme: "xadrez"}
				when:  "pick madeira, visit regras, return"
				then:  "output.theme == \"madeira\" && output.themeAfterNavigation == output.theme && output.theme in [\"xadrez\", \"formica\", \"neon\", \"madeira\"]"
			}
			"test-play-log": {
				of: "Play"
				says:  "every card and every word lands in the log in order, and nothing is ever rewritten"
				given: {cards: 4, words: 2}
				when:  "play a hand"
				then:  "output.rows == input.cards + input.words && output.ordered && output.updates == 0 && output.deletes == 0"
			}
			"test-offline": {
				of: "arena"
				says:  "after the statics load the app issues no request, and a match plays out with the network cut"
				given: {network: "cut after load"}
				when:  "play a match"
				then:  "output.requestsDuringMatch == 0 && output.handsCompleted > 0"
			}
			"test-no-self-raise": {
				of: "Match"
				says:  "the right to climb belongs to the side that accepted, so no side calls twice in a row"
				given: {calledBy: "us", answer: "accept", rung: 3}
				when:  "the raise is accepted"
				then:  "output.callableBySameSide == false && output.callableByOtherSide == true && output.stake == input.rung"
			}
			"test-same-table": {
				of: "arena"
				says:  "the match outlives the tab, so a reload sits back down at the table it left rather than opening a second one"
				given: {matchId: "m1", handNo: 3}
				when:  "the page is reloaded"
				then:  "output.matchId == input.matchId && output.handNo == input.handNo && output.playingMatches == 1"
			}
			"test-table-memory": {
				of: "Round"
				says:  "nothing is collected until the hand ends: closed tricks keep their cards and their winner"
				given: {playsSoFar: 4}
				when:  "two tricks close"
				then:  "output.tricksOnTable == 2 && output.cardsOnTable == input.playsSoFar && output.closedTricksWithOneWinner == 2"
			}
			"test-variant-words": {
				of: "arena"
				says:  "the vocabulary is the variant's, on the table and on the rules screen alike — gaucho speaks paulista's words, and the three Rio de la Plata variants speak one Spanish vocabulary of their own"
				given: {variants: ["paulista", "mineiro", "gaucho", "argentino", "uruguayo", "paraguayo"]}
				when:  "render"
				then:  "output.paulista == [\"vaza\", \"partida\"] && output.mineiro == [\"rodada\", \"jogo\"] && output.gaucho == output.paulista && output.argentino == [\"baza\", \"partida\"] && output.uruguayo == output.argentino && output.paraguayo == output.argentino && output.rulesScreenWords == output.tableWords && !output.anyWords.exists(w, w == \"queda\")"
			}
			"test-mao-and-pe": {
				of: "Round"
				says:  "the mão passes one seat per hand and the pé is the seat before it in the order"
				given: {seats: "1v1", hands: 4}
				when:  "deal four hands"
				then:  "output.leaders == [\"you\", \"eles1\", \"you\", \"eles1\"] && output.leaders4 == [\"you\", \"eles1\", \"parca\", \"eles2\"]"
			}
			"test-nos-eles": {
				of: "Match"
				says:  "the scoreboard is a truco scoreboard: nós and whoever is across the table, counted in markers the table has to hand, with no house anywhere"
				given: {score: 7, opponent_name: "Dona Cida"}
				when:  "render"
				then:  "output.left == \"Nós\" && output.right == input.opponent_name && !output.words.exists(w, w.contains(\"casa\")) && output.markers == input.score"
			}
			"test-persona-tell": {
				of: "arena"
				says:  "every opponent tells you a beat before they call, in their own words"
				given: {opponent: "cida"}
				when:  "the house decides to call"
				then:  "output.tellPrecedesCall == true && output.tell.size() > 0"
			}
			"test-touch-and-motion": {
				of: "arena"
				says:  "every target is at least a thumb wide and only the stake loops, collapsing under reduced motion"
				given: {minSize: 24}
				when:  "render"
				then:  "output.smallestTarget >= input.minSize && output.loopingAnimations == 1 && output.reducedMotionLoops == 0"
			}
			"test-custom-dropdown": {
				of: "arena"
				says:  "pickers render custom in-page menus rather than OS native popups"
				given: {picker: "theme"}
				when:  "open"
				then:  "output.isNativeSelect == false"
			}
			"test-profile-bar": {
				of: "arena"
				says:  "profile bar displays the player's seat name and guest status"
				given: {guest: true, seat: "you"}
				when:  "render"
				then:  "output.seat == \"you\" && output.guest == true"
			}
			"test-rules-screen": {
				of: "regras"
				says:  "rules screen explains all six variants and their ladders, and shows envido and flor only for the three that carry them"
				given: {screen: "regras", brazilian: ["paulista", "mineiro", "gaucho"], rioplatense: ["argentino", "uruguayo", "paraguayo"]}
				when:  "render"
				then:  "output.hasPaulista && output.hasMineiro && output.hasGaucho && output.hasArgentino && output.hasUruguayo && output.hasParaguayo && input.brazilian.all(v, !output.hasEnvidoFlor[v]) && input.rioplatense.all(v, output.hasEnvidoFlor[v])"
			}
			"test-dark-twin": {
				of: "arena"
				says:  "every screen renders with theme support for dark and light appearance"
				given: {theme: "neon"}
				when:  "render"
				then:  "output.hasContrast == true"
			}
			"test-multiplayer-room": {
				of: "Match"
				says:  "a multiplayer match has a room code, supports online sync, and pairs two remote seats"
				given: {code: "TRUCO-8821", seats: 2}
				when:  "create room"
				then:  "output.code == input.code && output.seats == 2"
			}
			"test-fog-of-war": {
				of: "Held"
				says:  "replicated cards held by opponents are masked with card back tokens until played"
				given: {seat: "them", card: "back"}
				when:  "replicate"
				then:  "output.card == \"back\" && output.rank == null && output.suit == null"
			}
			"test-slot-tracking": {
				of: "Play"
				says:  "cards are played from a specific physical hand slot index preserving opponent tells"
				given: {slot: 1, card: "4♣"}
				when:  "play card"
				then:  "output.from_slot == 1 && output.card == \"4♣\""
			}
		}
	}
}

// The terminal's statics ride the cluster's caddy image; without this
// wiring the image bakes only the ladder docs and every route 404s. The
// opponents' portraits are named by shell/shared/table.css, which pronto does
// not read, so they are listed here.
_portraits: [for p in ["bigode", "cida", "jordi", "nezinho", "osvaldo", "tabare", "tiao", "tiao_queijo", "xiru"] {
	file:   "shell/assets/\(p).png"
	target: "/srv/shell/assets/\(p).png"
}]
_converseAssets: [for f in ["converse.min.js", "converse.min.css", "emoji.json", "webfonts/baumans.ttf", "webfonts/muli.ttf"] {
	file:   "conversation/dist/converse/\(f)"
	target: "/srv/shell/vendor/converse/\(f)"
}]
cluster: (pronto.#DefaultCluster & {"code": code, statics: list.Concat([terminal.surface.statics, _portraits, _converseAssets])}).out
cluster: surface: targets: conversation: bayt.healthcheck.http200 & {
	activate: ""
	"process-compose": activate: "mise x --"
	healthcheck: {
		port:         8767
		path:         "/conversation/health"
		start_period: "15s"
	}
	entrypoint: {
		shell: "nu"
		do:    "^deno run --frozen --cached-only --config conversation/deno.json --lock conversation/deno.lock --allow-net --allow-env --allow-read=conversation/dist/converse conversation/server.ts"
		env: {
			PORT:                       "8767"
			DATABASE_URL:               ["postgres://${POSTGRES_USER:-postgres}:${POSTGRES_PASSWORD:-postgres}@", {peer: "database", port: "pg"}, "/${POSTGRES_DB:-truco}?sslmode=disable"]
			PRONTO_RASTER_URL:          {peer: "raster", port: "http", prefix: "http://"}
			TSBIFROST_URL:              "${TSBIFROST_URL:-}"
			AI_LOCAL_OLLAMA_HOST:       "${AI_LOCAL_OLLAMA_HOST:-}"
			OLLAMA_HOST:                "${OLLAMA_HOST:-}"
			OLLAMA_MODEL:               "${OLLAMA_MODEL:-gemma4:e4b}"
			CONVERSATION_CHANNEL_TOKEN: "${CONVERSATION_CHANNEL_TOKEN:-dev-conversation-channel-token}"
			WHATSAPP_BRIDGE_ENABLED:    "${WHATSAPP_BRIDGE_ENABLED:-1}"
		}
		after: {
			database: "healthy"
			migrate:  "completed"
			raster:   "healthy"
		}
	}
	dockerfile: {
		from: name: "denoland/deno:debian-2.9.7@sha256:fa335acdf6b72106eda2cb6a8cb5f4187e7630e357467489db4b2e7352d5e432"
		workdir: "/app"
		copy: [{
			srcs: [
				"conversation/deno.json",
				"conversation/deno.lock",
				"conversation/build.ts",
				"conversation/host.html",
				"conversation/host.css",
				"conversation/host.js",
				"conversation/embed.html",
				"conversation/embed.css",
				"conversation/embed.js",
				"conversation/oracle.svg",
				"conversation/xmpp.html",
				"conversation/xmpp-boteco.css",
				"conversation/xmpp-client.js",
				"conversation/db.ts",
				"conversation/durable.ts",
				"conversation/game.ts",
				"conversation/http.ts",
				"conversation/postgres-db.ts",
				"conversation/render.ts",
				"conversation/resolve.ts",
				"conversation/screen.ts",
				"conversation/server.ts",
				"conversation/xmpp.ts",
				"conversation/xmpp-xml.ts",
			]
			dst: "/app/conversation/"
		}, {
			srcs: ["shell/shared/table.css"]
			dst:  "/app/shell/shared/"
		}, {
			srcs: ["machines/match.js"]
			dst:  "/app/machines/"
		}]
		preamble: ["ENV PORT=8767"]
		epilogue: [
			"RUN deno install --frozen --config conversation/deno.json --lock conversation/deno.lock",
			"RUN deno run --frozen --config conversation/deno.json --lock conversation/deno.lock --allow-read --allow-write=conversation conversation/build.ts --assets-only --cached-only",
			"RUN deno cache --frozen --config conversation/deno.json --lock conversation/deno.lock conversation/server.ts",
		]
		cmd: ["run", "--frozen", "--cached-only", "--config", "conversation/deno.json", "--lock", "conversation/deno.lock", "--allow-net", "--allow-env", "--allow-read=conversation/dist/converse", "conversation/server.ts"]
	}
	srcs: globs: [
		"conversation/deno.json",
		"conversation/deno.lock",
		"conversation/build.ts",
		"conversation/host.html",
		"conversation/host.css",
		"conversation/host.js",
		"conversation/embed.html",
		"conversation/embed.css",
		"conversation/embed.js",
		"conversation/oracle.svg",
		"conversation/xmpp.html",
		"conversation/xmpp-boteco.css",
		"conversation/xmpp-client.js",
		"conversation/db.ts",
		"conversation/durable.ts",
		"conversation/game.ts",
		"conversation/http.ts",
		"conversation/postgres-db.ts",
		"conversation/render.ts",
		"conversation/resolve.ts",
		"conversation/screen.ts",
		"conversation/server.ts",
		"conversation/xmpp.ts",
		"conversation/xmpp-xml.ts",
		"shell/shared/table.css",
		"machines/match.js",
	]
	compose: {
		depends_on: {
			database: condition: "service_healthy"
			migrate: condition:  "service_completed_successfully"
			raster: condition:   "service_healthy"
		}
		environment: {
			PORT:                       "8767"
			DATABASE_URL:               "postgresql://${POSTGRES_USER:-postgres}:${POSTGRES_PASSWORD:-postgres}@database:5432/${POSTGRES_DB:-truco}"
			PRONTO_RASTER_URL:          "http://raster:8091"
			TSBIFROST_URL:              "${TSBIFROST_URL:-}"
			AI_LOCAL_OLLAMA_HOST:       "${AI_LOCAL_OLLAMA_HOST:-}"
			OLLAMA_HOST:                "${OLLAMA_HOST:-}"
			OLLAMA_MODEL:               "${OLLAMA_MODEL:-smollm3:latest}"
			CONVERSATION_CHANNEL_TOKEN: "${CONVERSATION_CHANNEL_TOKEN:-dev-conversation-channel-token}"
			WHATSAPP_BRIDGE_ENABLED:    "${WHATSAPP_BRIDGE_ENABLED:-1}"
		}
		restart: "on-failure"
	}
}
cluster: surface: targets: whatsapp: bayt.healthcheck.http200 & {
	activate: ""
	"process-compose": activate: "mise x --"
	healthcheck: {
		port:         8772
		path:         "/whatsapp/health"
		start_period: "60s"
	}
	entrypoint: {
		shell: "nu"
		do:    "cd conversation/whatsmeow; ^mise install; ^mise x -- go run . --serve --listen=127.0.0.1:8772 --base-path=/whatsapp --session=.session"
		env: {
			TRUCO_CONVERSATION_URL:     "http://127.0.0.1:8767/conversation"
			CONVERSATION_CHANNEL_TOKEN: "${CONVERSATION_CHANNEL_TOKEN:-dev-conversation-channel-token}"
			WHATSAPP_MAX_TABLES:        "${WHATSAPP_MAX_TABLES:-10}"
			WHATSAPP_SESSION_TTL:       "${WHATSAPP_SESSION_TTL:-1h}"
		}
		after: conversation: "healthy"
	}
	dockerfile: {
		from: name: "golang:1.27.1-alpine@sha256:8a5910f31396cd4d89662f56c68b3ae31d374308270a1c3bd96672ee5ed43414"
		workdir: "/src"
		copy: [{
			srcs: [
				"conversation/whatsmeow/go.mod",
				"conversation/whatsmeow/go.sum",
				"conversation/whatsmeow/*.go",
			]
			dst: "/src/"
		}]
		preamble: ["ENV GOTOOLCHAIN=local CGO_ENABLED=0"]
		epilogue: [
			"RUN go mod download",
			"RUN go build -trimpath -o /usr/local/bin/truco-whatsmeow .",
		]
		cmd: ["/usr/local/bin/truco-whatsmeow", "--serve", "--listen=0.0.0.0:8772", "--base-path=/whatsapp", "--session=/tmp/truco-whatsmeow"]
	}
	srcs: globs: [
		"conversation/whatsmeow/go.mod",
		"conversation/whatsmeow/go.sum",
		"conversation/whatsmeow/*.go",
	]
	compose: {
		depends_on: conversation: condition: "service_healthy"
		environment: {
			TRUCO_CONVERSATION_URL:     "http://conversation:8767/conversation"
			CONVERSATION_CHANNEL_TOKEN: "${CONVERSATION_CHANNEL_TOKEN:-dev-conversation-channel-token}"
			WHATSAPP_MAX_TABLES:        "${WHATSAPP_MAX_TABLES:-10}"
			WHATSAPP_SESSION_TTL:       "${WHATSAPP_SESSION_TTL:-1h}"
		}
		restart: "on-failure"
	}
}
terminal: (pronto.#DefaultTerminal & {"code": code}).out
loop: (pronto.#DefaultLoop & {"code": code, "cluster": cluster, "terminal": terminal}).out

// The only tier below the cluster where a fact about the table AS A WHOLE
// holds still: the engine, the pickers and the fold run together, so a claim
// about the sitting is not a claim about one region.
loop: surface: checks: "arena": {
	verb: "test"
	unit: {files: ["tests/arena.test.ts"], seeded: false}
	cmds: [
		"\(_battery.rule); deno test \(_battery.flags) --unstable-raw-imports --no-check --allow-env --allow-read tests/arena.test.ts",
	]
	note: "the whole screen mounted against a stepped clock: one sitting, conserved score, a fresh epoch"
}

loop: surface: checks: "fuel_mutations": {
	verb: "test"
	unit: {files: ["tests/fuel_mutations_storybook.test.ts"], seeded: false}
	cmds: [
		"\(_battery.rule); deno test \(_battery.flags) --unstable-raw-imports --no-check --allow-env --allow-read tests/fuel_mutations_storybook.test.ts",
	]
	note: "deterministic fuel budget, outbox mutation lifecycle, and read-only storybook state injection"
}

loop: surface: checks: "online_machine": {
	verb: "test"
	unit: {files: ["tests/online-machine.test.ts", "tests/lobby-machine.test.ts", "tests/retained-edge.test.ts", "tests/online-screens.test.ts"], seeded: false}
	cmds: [
		"\(_battery.rule); deno test \(_battery.flags) --unstable-raw-imports --allow-env --allow-read tests/online-machine.test.ts tests/lobby-machine.test.ts",
		"\(_battery.rule); deno test \(_battery.flags) --allow-read --allow-env tests/retained-edge.test.ts",
		"\(_battery.rule); \(pronto.#DenoGate) test test --node-config \(_battery.flags) --unstable-raw-imports --allow-sys=homedir tests/online-sql.test.ts",
		"\(_battery.rule); deno test \(_battery.flags) --unstable-raw-imports --no-check --allow-env --allow-read tests/online-screens.test.ts",
	]
	note: "complete mecha matches, wager authority, private hands, brink decisions, SQL surface policies/timers in PGlite, and mounted screens"
}

loop: surface: checks: "conversation": {
	verb: "test"
	unit: {files: [], seeded: false}
	cmds: [
		"deno run -A conversation/build.ts",
		"deno test --frozen --config conversation/deno.json --lock conversation/deno.lock --allow-read --allow-env conversation/test.ts conversation/xmpp.test.ts conversation/edge.pglite.test.ts",
	]
	note: "conversation runtime, RFC 7395 XMPP hub, HTTP security gates, and bundled PGlite edge hatch"
}

build: (pronto.#DefaultBuild & {"code": code, "loop": loop, "cluster": cluster, "terminal": terminal}).out

// The brief asks for an automated driver over the acceptance checklist, and a
// check no verb reaches does not exist: it needs the cluster up, so it lands
// at integrate beside the visual battery. This is the build seat's declared
// override seam — the app adds a check, it does not invent a verb.
// The machines through their surface rows in PostgreSQL, under the generated
// policies, with the ticker played by inserting its ticks: the cluster's
// database image, run by docker, and PostgREST beside it for the readers.
loop: surface: checks: "online_integration": {
	verb:     "integrate"
	priority: -1
	cmds: [
		"\(_battery.rule); with-env {BATTERY_REPORT_DIR: '.pronto/development/batteries'} { deno test \(_battery.flags) --unstable-raw-imports --allow-env --allow-read --allow-run=docker --allow-net=127.0.0.1 --allow-write=.pronto/development/batteries tests/online.integration.test.ts }",
	]
	note: "retained pre/post-upgrade match preservation, multi-session concurrency races, and two readers completing a Truco match through PostgREST in PostgreSQL"
}

build: checks: "acceptance": {
	srcs: ["tests/acceptance.ts", "tests/deno.json", "tests/deno.lock", "tests/localhost-door.ts", "tests/platform.ts"]
	priority: 1
	browser:  true
	cmds: [
		"\(_battery.check); with-env {BATTERY_REPORT_DIR: '.pronto/development/batteries'} { deno run --import-map \(_battery.imports) --config tests/deno.json --lock tests/deno.lock --frozen --unstable-raw-imports --allow-read --allow-write --allow-net --allow-env --allow-run --allow-sys --unsafely-ignore-certificate-errors=caddy,localhost tests/acceptance.ts . }",
	]
	note: "walks the brief's acceptance checklist against the running table: deal, play, raise, score, pickers, both screens"
}

out: pronto.#emit & {"code": code, "cluster": cluster, "terminal": terminal, "loop": loop, "build": build}
