"use strict";

/*
 * Shared settings schema for Shisu-ko. This file is loaded before background.js, content.js and
 * popup.js (see manifest.json and popup.html), so all three see the same defaults.
 * To add a setting: add it here and add an input with the same id to popup.html.
 */

const SHISUKO_DEFAULT_SETTINGS = Object.freeze({
  // subtitles
  enabled: true,
  // JuraCore's address. Loopback only: background.js uses nothing else, since the token goes with
  // every request (coreBase()).
  coreUrl: "http://127.0.0.1:8780",
  // Bridge: the old Shisu-ko server's address (server/), asked when JuraCore does not answer.
  // Goes with server/.
  serverUrl: "http://127.0.0.1:8790",
  fontScale: 1.0,
  pauseOnHover: true,
  lingerSeconds: 0.3,
  showTranscript: false,
  hideNativeCaptions: false,
  showStatus: true,
  // The status badge in the player's top left, errors included; off (Alt+Shift+H) shows nothing.
  // showStatus above only drops the progress messages.
  statusBadge: true,
  // Left/Right jump to the previous/next subtitle instead of YouTube's 5 s seek.
  arrowKeysJumpCues: true,
  // subtitle style and position. The defaults reproduce the look before these settings existed.
  // Where the subtitle sits, chosen by dragging its grip or in the popup: "video-bottom" |
  // "video-top" | "window-bottom" | "video-left" | "video-right" (the sides in vertical text).
  // Fullscreen keeps every dock inside the video without changing the setting.
  subDock: "video-bottom",
  subPosition: 11, // % of the player height between the bottom edge and the subtitle box (video-bottom)
  subFixedBottom: false, // video-bottom: keep the height when YouTube's controls fade out, instead of dropping
  subFont: "default", // "default" | "rounded" | "mincho" | "gothic-bold"
  // A font family installed on this computer, put in front of the preset's stack; the preset
  // stays the fallback and still decides the weight. Empty means the preset alone.
  subFontFamily: "",
  subTextColor: "#ffffff",
  subBackgroundOpacity: 72, // % alpha of the black box behind the text
  subOutline: false, // draw a black outline instead of relying on the box
  showSubtitleGrip: true,
  showMiningButtons: true,
  transcriptSide: "right", // "right" | "left"
  // transcription
  // The model JuraCore's session asks for, exactly (a name from its registry, GET /v1/models, or a
  // Hugging Face repo id "owner/name"). Empty means JuraCore's own default_model.
  model: "",
  // Server options the popup's Start server button passes to run.cmd / run.sh, as typed, from the
  // list in start-options.js (SHISUKO_START_OPTIONS), which server/native_host.py checks again.
  // Empty starts the server with its defaults, as the button always did.
  startOptions: "",
  // sentence mining
  // JuraCore attaches a line's audio and picture to a new Yomitan note when it matches a line of
  // the video playing; off, it attaches only what the viewer mines by hand (Alt+Shift+M). The
  // field names and the clip settings below are the session's enrichment registration
  // (PUT /v1/sessions/{id}/anki).
  autoMine: true,
  // A JuraCore card template ("default", say): with one, Alt+Shift+M and a line's button create a
  // card from it (POST /v1/actions/anki.mine, kind create). Empty, they fill the newest card (kind attach,
  // newest), which is what Yomitan just made. There is no built-in template.
  mineTemplate: "",
  ankiImageField: "Picture",
  ankiAudioField: "SentenceAudio",
  ankiSentenceField: "",
  // Word/expression field, used to match a new card to its subtitle; empty means the note's
  // first field.
  ankiWordField: "",
  clipPaddingMs: 200,
  includeMiningContext: false,
  clipFormat: "mp3",
  // The note field holding Yomitan's pitch accent ({pitch-accent-categories}, {pitch-accent-positions}
  // or {pitch-accents}); empty means the first field whose name contains "pitch" or "accent".
  ankiPitchField: "",
  // word colours (both off by default: they need Anki running and a deck to look at)
  // Colour each word of a line by the state of its Anki card: green learned, yellow learning,
  // orange suspended, red new; a word with no card keeps the text colour.
  cardStatus: false,
  // The deck whose cards are looked at; empty means the deck the last mined card went to.
  cardStatusDeck: "",
  // An overbar in the colour of the word's pitch accent pattern (blue heiban, red atamadaka,
  // orange nakadaka, green odaka), read from the card's pitch accent field of the same deck.
  pitchAccent: false,
  // The viewer's own known words, one per line: drawn as learned whatever their card says, and
  // words that are in no deck. Alt+Shift+K adds the word under the pointer, or takes it out again.
  knownWords: "",
  // Particles count as known: a particle (は, に, から, です …) or a grammar word (ある, いる, する,
  // まだ, この, こと … : GRAMMAR_WORDS in words.js) that no card, known word or name rule takes is
  // drawn as learned, green wherever it stands. Off, a line colours its words alone,
  // as 0.12.0 did. Off by default: a colour says what the viewer's own deck says, and no card
  // stands behind a particle.
  particlesKnown: false,
  // Katakana words count as known: a katakana run that no card, known word or name rule takes is
  // drawn as learned.
  katakanaKnown: false,
  // Names and Latin text in blue: a place name, a name with its suffix, or a Latin run (OK, YouTube)
  // drawn "proper". Off by default: a colour says what the viewer's own deck says, and no card
  // stands behind a name. Off, a name is still read whole, so no deck word is found inside it.
  properNames: false,
});
