"use strict";

const DECKS = {
  hiragana: "Хирагана",
  katakana: "Катакана",
  kanji: "N5 ханз",
  vocab: "N5 үгийн сан"
};
const QUIZZES = { kanji: "Ханзны уншлага", vocab: "Үгийн утга" };
const STORAGE_PREFIX = "n5-flashcard:v1:";
const THEME_KEY = STORAGE_PREFIX + "theme";
const CARD_PREFIX = STORAGE_PREFIX + "card:";
const SOUND_KEY = STORAGE_PREFIX + "effects-muted";
const STUDY_PREFIX = STORAGE_PREFIX + "study:";
const BEST_TIME_PREFIX = STORAGE_PREFIX + "match-best:";
const DAY = 24 * 60 * 60 * 1000;
const INTERVALS = [1, 3, 7, 14, 30];
const QUIZ_LENGTH = 10;
const PAIR_COUNT = 6;
const DAILY_GOAL = 15;
const XP_PER_CARD = 10;
const PRACTICE_EVENT = "practice";
const GRADES = ["again", "hard", "known"];
const TTS_URL = "https://dict.youdao.com/dictvoice?audio=";
const SPEECH_START_TIMEOUT = 3000;

const byId = id => document.getElementById(id);
const deckTabs = Array.from(document.querySelectorAll(".deck-tab"));
const modeButtons = Array.from(document.querySelectorAll(".mode-button"));
const flashPanel = byId("flash-panel");
const quizPanel = byId("quiz-panel");
const matchPanel = byId("match-panel");
const loadPanel = byId("load-panel");
const progressPanel = byId("progress-panel");
const progress = new Map();
const studyDays = new Map();
const bestTimes = new Map();

let decks;
let mode = "learn";
let selectedDeck = "hiragana";
let session;
let quiz;
let cardView;
let activeSpeech;
let matchRound;
let effectsMuted = false;
let effectsContext;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, className, action) {
  const node = element("button", className, label);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

function focus(node) {
  node.focus({ preventScroll: true });
}

function readStorage(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    byId("storage-status").hidden = false;
    return null;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    byId("storage-status").hidden = false;
    return false;
  }
}

function localDay(date = new Date(Date.now())) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return date.getFullYear() + "-" + month + "-" + day;
}

function setStudyEvent(key, saved) {
  const [date, event] = key.slice(STUDY_PREFIX.length).split(":");
  if (!date || !event) return;
  if (saved) {
    if (!studyDays.has(date)) studyDays.set(date, new Set());
    studyDays.get(date).add(event);
  } else {
    const events = studyDays.get(date);
    events?.delete(event);
    if (events?.size === 0) studyDays.delete(date);
  }
}

function loadStudyDays() {
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(STUDY_PREFIX)) setStudyEvent(key, true);
    }
  } catch {
    byId("storage-status").hidden = false;
  }
}

function recordStudy(event = PRACTICE_EVENT) {
  const date = localDay();
  if (!studyDays.get(date)?.has(event)) {
    const key = STUDY_PREFIX + date + ":" + event;
    setStudyEvent(key, true);
    writeStorage(key, "1");
  }
  renderStudentProgress();
}

function cardsStudied(events) {
  return events ? events.size - Number(events.has(PRACTICE_EVENT)) : 0;
}

function renderStudentProgress() {
  const date = new Date(Date.now());
  const today = cardsStudied(studyDays.get(localDay(date)));
  let xp = 0;
  for (const events of studyDays.values()) xp += cardsStudied(events) * XP_PER_CARD;
  if (!studyDays.has(localDay(date))) date.setDate(date.getDate() - 1);
  let streak = 0;
  while (studyDays.has(localDay(date))) {
    streak += 1;
    date.setDate(date.getDate() - 1);
  }

  const level = Math.floor(xp / (DAILY_GOAL * XP_PER_CARD)) + 1;
  const rank = level >= 5 ? "Ханзны Мастер" : level >= 3 ? "N5 Сурагч" : "Эхлэн суралцагч";
  const metrics = { "streak-value": streak, "xp-value": xp, "level-rank": "Түвшин " + level + " · " + rank, "daily-value": today };
  for (const [id, value] of Object.entries(metrics)) {
    const metric = byId(id);
    if (metric) metric.textContent = value;
  }
  const dailyProgress = byId("daily-progress");
  if (dailyProgress) dailyProgress.value = Math.min(today, DAILY_GOAL);
}

function parseProgress(value) {
  try {
    const record = JSON.parse(value);
    if (record && GRADES.includes(record.grade) &&
        Number.isFinite(record.dueAt) && record.dueAt >= 0 &&
        Number.isInteger(record.streak) && record.streak >= 0) {
      return record;
    }
  } catch {
    // A damaged entry can be learned again.
  }
  return undefined;
}

function scheduleGrade(grade, previous, now) {
  if (grade === "again") return { grade, streak: 0, dueAt: now };
  if (grade === "hard") return { grade, streak: 0, dueAt: now + DAY };
  const priorStreak = previous?.grade === "known" ? previous.streak : 0;
  const streak = Math.min(priorStreak + 1, INTERVALS.length);
  return { grade, streak, dueAt: now + INTERVALS[streak - 1] * DAY };
}

function due(card, now) {
  const record = progress.get(card.id);
  return record !== undefined && record.dueAt <= now;
}

function allCards() {
  return Object.values(decks).flat();
}

function renderProgress() {
  if (!decks) return;
  const cards = decks[selectedDeck];
  const now = Date.now();
  const mastered = cards.filter(card => progress.get(card.id)?.grade === "known").length;
  const dueCount = cards.filter(card => due(card, now)).length;
  const newCount = cards.filter(card => !progress.has(card.id)).length;
  const all = allCards();
  const overall = all.filter(card => progress.get(card.id)?.grade === "known").length;

  byId("progress-deck").textContent = DECKS[selectedDeck];
  byId("mastered-count").textContent = mastered;
  byId("deck-total").textContent = "/ " + cards.length;
  byId("deck-progress").max = cards.length;
  byId("deck-progress").value = mastered;
  byId("progress-mastered").textContent = mastered;
  byId("progress-due").textContent = dueCount;
  byId("progress-new").textContent = newCount;
  byId("overall-count").textContent = overall + " / " + all.length;
  byId("review-shortcut").hidden = dueCount === 0 || mode === "review";
}

function applyTheme(theme) {
  const dark = theme === "dark";
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  const themeColor = document.querySelector('meta[name="theme-color"]');
  if (themeColor) themeColor.content = dark ? "#191623" : "#f8f7fc";
  const toggle = byId("theme-toggle");
  if (!toggle) return;
  toggle.setAttribute("aria-pressed", String(dark));
  const icon = toggle.querySelector(".theme-icon");
  const name = toggle.querySelector(".theme-name");
  if (icon) icon.textContent = dark ? "☀" : "☾";
  if (name) name.textContent = dark ? "Гэрэлтэй горим" : "Харанхуй горим";
}

function applyEffectsMuted(muted) {
  effectsMuted = muted;
  const toggle = byId("sound-toggle");
  if (!toggle) return;
  const label = muted ? "Дууны эффектийг нээх" : "Дууны эффектийг хаах";
  toggle.setAttribute("aria-pressed", String(muted));
  toggle.setAttribute("aria-label", label);
  toggle.title = label;
  const icon = toggle.querySelector(".sound-toggle-icon");
  if (icon) icon.textContent = muted ? "🔇" : "🔊";
}

const EFFECT_NOTES = {
  flip: [[465, 0, 0.06]],
  correct: [[523, 0, 0.12], [659, 0.08, 0.15], [784, 0.16, 0.17]],
  wrong: [[135, 0, 0.14]]
};

function playEffect(effect) {
  if (effectsMuted) return;
  const AudioContext = window.AudioContext ?? window.webkitAudioContext;
  if (!AudioContext) return;

  try {
    effectsContext ??= new AudioContext();
    const play = () => {
      if (effectsMuted) return;
      const context = effectsContext;
      const start = context.currentTime;
      for (const [frequency, delay, duration] of EFFECT_NOTES[effect]) {
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        const when = start + delay;
        oscillator.type = effect === "wrong" ? "triangle" : "sine";
        oscillator.frequency.value = frequency;
        gain.gain.setValueAtTime(0.0001, when);
        gain.gain.exponentialRampToValueAtTime(0.065, when + 0.014);
        gain.gain.exponentialRampToValueAtTime(0.0001, when + duration);
        oscillator.connect(gain).connect(context.destination);
        oscillator.start(when);
        oscillator.stop(when + duration);
      }
    };
    if (effectsContext.state === "suspended") effectsContext.resume().then(play).catch(() => {});
    else play();
  } catch {
    // A sound effect never blocks a study action.
  }
}

function celebrate() {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  document.querySelector(".confetti-layer")?.remove();
  const layer = element("div", "confetti-layer");
  layer.setAttribute("aria-hidden", "true");
  const colors = ["#7654cc", "#f4b846", "#36a781", "#eb7196", "#6c98e7"];
  for (let index = 0; index < 26; index += 1) {
    const piece = element("i");
    piece.style.left = Math.random() * 100 + "%";
    piece.style.background = colors[index % colors.length];
    piece.style.animationDelay = Math.random() * 0.22 + "s";
    piece.style.setProperty("--confetti-drift", (Math.random() - 0.5) * 140 + "px");
    piece.style.setProperty("--confetti-spin", (Math.random() - 0.5) * 760 + "deg");
    layer.append(piece);
  }
  document.body.append(layer);
  window.setTimeout(() => layer.remove(), 1250);
}

function stopSpeech() {
  if (!activeSpeech) return;
  const playback = activeSpeech;
  finishSpeech(playback);
  if (playback.audio) playback.audio.pause();
  else if (playback.utterance) cancelNativeSpeech();
}

function cancelNativeSpeech() {
  try {
    window.speechSynthesis.cancel();
  } catch {
    // A blocked speech engine should not prevent audio playback.
  }
}

function setSpeechPlaying(playback, playing) {
  if (activeSpeech === playback) playback.trigger.classList.toggle("is-playing", playing);
}

function finishSpeech(playback) {
  if (activeSpeech !== playback) return;
  activeSpeech = undefined;
  clearTimeout(playback.startTimer);
  playback.trigger.classList.remove("is-playing");
}

function playFallbackAudio(playback) {
  if (activeSpeech !== playback || playback.audio) return;
  clearTimeout(playback.startTimer);
  setSpeechPlaying(playback, false);

  if (playback.utterance) {
    playback.utterance.onstart = null;
    playback.utterance.onend = null;
    playback.utterance.onerror = null;
    playback.utterance = undefined;
    cancelNativeSpeech();
  }

  const failed = error => {
    if (activeSpeech !== playback) return;
    finishSpeech(playback);
    const { trigger } = playback;
    trigger.dataset.audioError = error?.name === "NotAllowedError" ? "blocked" : "failed";
    trigger.title = "Дуудлагыг дахин сонсох";
    trigger.setAttribute("aria-label", trigger.title);
  };
  const cleanText = playback.text.replace(/[。、？！「」『』（）()・〜～\s,.?!]+/g, "");
  if (!cleanText) {
    failed();
    return;
  }

  try {
    const audio = new Audio(TTS_URL + encodeURIComponent(cleanText) + "&le=jap");
    playback.audio = audio;
    audio.onplaying = () => setSpeechPlaying(playback, true);
    audio.onwaiting = audio.onpause = () => setSpeechPlaying(playback, false);
    audio.onended = () => finishSpeech(playback);
    audio.onerror = failed;
    audio.play()?.catch(failed);
  } catch (error) {
    failed(error);
  }
}

function speakJapanese(text, trigger) {
  stopSpeech();
  const retry = trigger.dataset.audioError;
  if (retry) {
    delete trigger.dataset.audioError;
    trigger.title = "Дуудлага сонсох";
    trigger.setAttribute("aria-label", "Картын дуудлагыг сонсох");
  }
  const playback = { text, trigger };
  activeSpeech = playback;

  if (retry === "blocked" || !window.speechSynthesis || !window.SpeechSynthesisUtterance) {
    playFallbackAudio(playback);
    return;
  }

  try {
    const voices = window.speechSynthesis.getVoices?.() ?? [];
    const voice = voices.find(item => item.lang.toLowerCase().startsWith("ja"));
    if (!voice) {
      playFallbackAudio(playback);
      return;
    }
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "ja-JP";
    u.rate = 0.9;
    u.voice = voice;
    playback.utterance = u;
    u.onstart = () => {
      clearTimeout(playback.startTimer);
      setSpeechPlaying(playback, true);
    };
    u.onend = () => finishSpeech(playback);
    u.onerror = () => playFallbackAudio(playback);
    playback.startTimer = setTimeout(() => playFallbackAudio(playback), SPEECH_START_TIMEOUT);
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(u);
  } catch {
    playFallbackAudio(playback);
  }
}

async function fetchCards(file) {
  const response = await fetch("data/" + file + ".json");
  if (!response.ok) throw new Error(file + " failed to load (" + response.status + ")");
  const cards = await response.json();
  if (!Array.isArray(cards)) throw new Error(file + " must contain an array");
  return cards;
}

function updateNavigation() {
  const deckPanel = mode === "match" ? matchPanel : flashPanel;
  for (const item of deckTabs) {
    const selected = selectedDeck === item.dataset.deck;
    item.setAttribute("aria-selected", String(selected));
    item.setAttribute("aria-controls", deckPanel.id);
    item.tabIndex = selected ? 0 : -1;
  }
  deckPanel.setAttribute("aria-labelledby", "deck-" + selectedDeck);
  for (const item of modeButtons) {
    item.setAttribute("aria-pressed", String(mode === item.dataset.mode));
  }
}

function newSession() {
  const source = decks[selectedDeck];
  let queue = source.slice();
  if (mode === "review") {
    const now = Date.now();
    queue = queue.filter(card => due(card, now));
    queue.sort((first, second) => progress.get(first.id).dueAt - progress.get(second.id).dueAt);
  }
  session = { queue, total: queue.length };
}

function showMode(nextMode, moveFocus = false) {
  if (!decks || (nextMode === "match" && !matchPanel)) return;
  stopSpeech();
  stopMatching();
  mode = nextMode;
  updateNavigation();
  flashPanel.hidden = mode !== "learn" && mode !== "review";
  quizPanel.hidden = mode !== "quiz";
  if (matchPanel) matchPanel.hidden = mode !== "match";
  cardView = undefined;

  if (mode === "quiz") {
    quiz = undefined;
    renderQuizMenu(moveFocus);
  } else if (mode === "match") {
    startMatching(moveFocus);
  } else {
    newSession();
    renderFlash(moveFocus);
  }
  renderProgress();
}

function selectDeck(deck) {
  if (!decks) return;
  if (deck === selectedDeck && mode !== "quiz") return;
  selectedDeck = deck;
  showMode(mode === "quiz" ? "learn" : mode);
}

function fillIllustration(card, image, icon) {
  icon.textContent = card.icon || "✦";
  image.addEventListener("load", () => {
    image.hidden = false;
    icon.hidden = true;
  });
  image.addEventListener("error", () => {
    image.hidden = true;
    icon.hidden = false;
  });
  if (card.image) image.src = card.image;
}

function renderExample(example, isSentence) {
  const item = element("li");
  const content = element("div", isSentence ? "example-text example-sentence" : "example-text");
  const japanese = example.jp ?? example.text;
  const hiragana = example.reading ?? example.kana ?? "";
  const text = element("strong", "", japanese);
  text.lang = "ja";
  content.append(text);
  if (hiragana && hiragana !== japanese) {
    const reading = element("small", "", hiragana);
    reading.lang = "ja";
    content.append(reading);
  }
  content.append(element("span", "", example.meaning));

  item.append(content);
  return item;
}

function flipCard(flipped) {
  if (!cardView || cardView.flipped === flipped) return;
  const { inner, front, back, frontControls, flipButton, backButton, meaning, grading, help } = cardView;
  cardView.flipped = flipped;
  inner.classList.toggle("is-flipped", flipped);
  front.inert = flipped;
  front.setAttribute("aria-hidden", String(flipped));
  back.inert = !flipped;
  back.setAttribute("aria-hidden", String(!flipped));
  if (frontControls) {
    frontControls.hidden = flipped;
    backButton.hidden = !flipped;
  }
  grading.hidden = !flipped;
  help.hidden = flipped;
  playEffect("flip");
  focus(flipped ? meaning : flipButton);
}

function gradeCard(card, grade) {
  if (!cardView?.flipped || session.queue[0] !== card) return;
  const key = CARD_PREFIX + card.id;
  const previous = progress.get(card.id);
  const next = scheduleGrade(grade, previous, Date.now());
  writeStorage(key, JSON.stringify(next));
  progress.set(card.id, next);
  session.queue.shift();
  if (grade === "again") session.queue.push(card);
  stopSpeech();
  recordStudy(card.id);
  if (grade === "known") playEffect("correct");
  renderFlash(true);
  renderProgress();
  if (mode === "review" && session.queue.length === 0) celebrate();
}

function renderStudyMessage(moveFocus) {
  const panel = element("div", "message-panel");
  const emptyReview = mode === "review" && session.total === 0;
  const title = element("h2", "", emptyReview ? "Одоогоор давтах карт алга" : "Картуудаа дуусгалаа!");
  title.tabIndex = -1;
  let message = "Дараагийн багцаа сонгох эсвэл энэ багцыг дахин эхлүүлээрэй.";
  if (emptyReview) message = "Сурах горимд картуудаа үнэлсний дараа давтах картууд энд гарна.";
  if (!emptyReview && mode === "review") message = "Товлосон хугацаа болоход картууд дахин гарна.";
  panel.append(
    title,
    element("p", "", message),
    button(mode === "review" ? "Сурах руу очих" : "Дахин эхлэх", "primary-button", () => showMode("learn", true))
  );
  flashPanel.replaceChildren(panel);
  if (moveFocus) focus(title);
}

function renderFlash(moveFocus = false) {
  cardView = undefined;
  const card = session.queue[0];
  if (!card) {
    renderStudyMessage(moveFocus);
    return;
  }

  const frame = byId("flash-template").content.cloneNode(true);
  const find = selector => frame.querySelector(selector);
  const heading = find(".active-deck-name");
  const front = find(".card-front");
  const back = find(".card-back");
  const meaning = find(".card-meaning");
  const flipButton = find(".flip-button");
  const backButton = find(".back-button");
  const japanese = find(".japanese-text");
  const oldCount = session.total - session.queue.length;
  const count = find(".session-count");
  const isKana = selectedDeck === "hiragana" || selectedDeck === "katakana";
  const isVocabulary = selectedDeck === "vocab";
  const traceTrigger = find(".trace-trigger");
  let frontControls;

  heading.textContent = DECKS[selectedDeck];
  count.textContent = session.queue.length + " карт үлдсэн";
  count.setAttribute("aria-label", oldCount + " карт дууссан, " + count.textContent);
  japanese.textContent = card.text;
  const characters = Array.from(card.text).length;
  japanese.classList.toggle("multi", characters > 1);
  japanese.classList.toggle("long", characters > 4);
  if (isKana) {
    find(".card-art").remove();
    front.classList.add("kana-front");
    frontControls = find(".face-controls");
    frontControls.classList.add("kana-controls");
    backButton.classList.add("kana-back");
    backButton.hidden = true;
    find(".flip-scene").after(frontControls, backButton);
  } else {
    fillIllustration(card, find(".word-image"), find(".word-icon"));
  }

  find(".answer-label").textContent = isKana ? "Дуудлага" : "Монгол утга";
  meaning.textContent = card.meaning;
  meaning.tabIndex = -1;
  find(".reading").textContent = card.reading;
  find(".romaji").textContent = card.romaji;
  for (const item of frame.querySelectorAll(".kanji-reading")) item.hidden = selectedDeck !== "kanji";
  if (selectedDeck === "kanji") {
    find(".onyomi").textContent = card.onyomi.join("、") || "—";
    find(".kunyomi").textContent = card.kunyomi.join("、") || "—";
    if (traceTrigger && traceContext && traceDialog?.showModal && byId("trace-guide")) {
      traceTrigger.hidden = false;
      traceTrigger.addEventListener("click", () => showTracing(card, traceTrigger));
    }
  }
  if (isVocabulary) find(".examples-heading").textContent = "Хэрэглээний жишээ";
  find(".examples").append(...card.examples.map(example => renderExample(example, isVocabulary)));

  find(".main-sound").addEventListener("click", event => speakJapanese(cardPronunciation(card), event.currentTarget));
  flipButton.addEventListener("click", () => flipCard(true));
  backButton.addEventListener("click", () => flipCard(false));
  front.addEventListener("click", event => {
    if (!event.target.closest("button")) flipCard(true);
  });
  for (const rating of frame.querySelectorAll(".grade-button")) {
    rating.addEventListener("click", () => gradeCard(card, rating.dataset.grade));
  }

  cardView = {
    card, speaker: find(".main-sound"), flipped: false, inner: find(".flip-inner"), grading: find(".grading"),
    help: find(".study-help"),
    flipButton, backButton, front, back, frontControls, meaning
  };
  flashPanel.replaceChildren(frame);
  if (moveFocus) focus(flipButton);
}

function shuffled(items) {
  const result = items.slice();
  for (let index = result.length - 1; index > 0; index -= 1) {
    const other = Math.floor(Math.random() * (index + 1));
    [result[index], result[other]] = [result[other], result[index]];
  }
  return result;
}

function bestMatchTime(deck) {
  const saved = Number(readStorage(BEST_TIME_PREFIX + deck));
  const current = bestTimes.get(deck);
  if (saved > 0 && Number.isFinite(saved)) return Math.min(saved, current ?? Infinity);
  return current;
}

function formatMatchTime(milliseconds) {
  if (milliseconds === undefined) return "—";
  const tenths = Math.floor(milliseconds / 100);
  const minutes = Math.floor(tenths / 600);
  const seconds = String(Math.floor(tenths / 10) % 60).padStart(2, "0");
  return minutes + ":" + seconds + "." + tenths % 10;
}

function stopMatching() {
  if (!matchRound) return;
  clearInterval(matchRound.timer);
  clearTimeout(matchRound.reveal);
  matchRound = undefined;
}

function startMatching(moveFocus = false) {
  stopMatching();
  const cards = [];
  const words = new Set();
  const meanings = new Set();
  for (const card of shuffled(decks[selectedDeck])) {
    if (words.has(card.text) || meanings.has(card.meaning)) continue;
    cards.push(card);
    words.add(card.text);
    meanings.add(card.meaning);
    if (cards.length === PAIR_COUNT) break;
  }

  const board = byId("match-board");
  board.replaceChildren();
  board.hidden = false;
  byId("match-deck").textContent = DECKS[selectedDeck];
  byId("match-time").textContent = formatMatchTime(0);
  byId("match-best").textContent = formatMatchTime(bestMatchTime(selectedDeck));
  byId("match-count").textContent = "0 / " + PAIR_COUNT;
  byId("match-reset").textContent = "Дахин эхлэх";
  byId("match-feedback").textContent = "Япон үгийг монгол утгатай нь хослуулаарай.";
  if (moveFocus) focus(byId("match-title"));

  if (cards.length < PAIR_COUNT) {
    byId("match-feedback").textContent = "Тоглоход өөр өөр утгатай зургаан карт хэрэгтэй.";
    board.hidden = true;
    return;
  }

  const round = { deck: selectedDeck, picked: null, matches: 0, startedAt: null, locked: false };
  matchRound = round;
  const choices = cards.flatMap(card => [
    { id: card.id, language: "ja", label: card.text },
    { id: card.id, language: "mn", label: card.meaning }
  ]);
  for (const choice of shuffled(choices)) {
    const tile = button(choice.label, "match-tile", () => pickMatchTile(round, choice, tile));
    tile.lang = choice.language;
    tile.dataset.cardId = choice.id;
    tile.setAttribute("aria-pressed", "false");
    board.append(tile);
  }
}

function completeMatching(round) {
  clearInterval(round.timer);
  const elapsed = Math.max(1, Math.round(performance.now() - round.startedAt));
  const previous = bestMatchTime(round.deck);
  const isRecord = previous === undefined || elapsed < previous;
  byId("match-time").textContent = formatMatchTime(elapsed);
  recordStudy();
  if (isRecord) {
    bestTimes.set(round.deck, elapsed);
    writeStorage(BEST_TIME_PREFIX + round.deck, String(elapsed));
    byId("match-best").textContent = formatMatchTime(elapsed);
    celebrate();
  }
  byId("match-feedback").textContent = isRecord ? "Шинэ дээд амжилт!" : "Зургаан хосоо бүгдийг оллоо!";
  byId("match-reset").textContent = "Дахин тоглох";
}

function pickMatchTile(round, choice, tile) {
  if (matchRound !== round || round.locked) return;
  if (round.startedAt === null) {
    round.startedAt = performance.now();
    round.timer = window.setInterval(() => {
      byId("match-time").textContent = formatMatchTime(performance.now() - round.startedAt);
    }, 100);
  }

  if (round.picked?.tile === tile) {
    tile.setAttribute("aria-pressed", "false");
    round.picked = null;
    return;
  }
  tile.setAttribute("aria-pressed", "true");
  if (!round.picked) {
    round.picked = { tile, choice };
    return;
  }

  const first = round.picked;
  round.picked = null;
  round.locked = true;
  const pair = [first.tile, tile];
  const correct = first.choice.id === choice.id && first.choice.language !== choice.language;
  const resultClass = correct ? "is-correct" : "is-wrong";
  const hadFocus = pair.includes(document.activeElement);
  for (const option of pair) option.classList.add(resultClass);
  playEffect(correct ? "correct" : "wrong");
  if (correct) {
    round.matches += 1;
    byId("match-count").textContent = round.matches + " / " + PAIR_COUNT;
    for (const option of pair) option.disabled = true;
  }
  const complete = round.matches === PAIR_COUNT;
  byId("match-feedback").textContent = correct ? "Зөв хос!" : "Дахин оролдоорой.";
  if (complete) completeMatching(round);

  round.reveal = window.setTimeout(() => {
    for (const option of pair) {
      option.classList.remove(resultClass);
      option.setAttribute("aria-pressed", "false");
      if (correct) option.classList.add("is-cleared");
    }
    if (complete) byId("match-board").hidden = true;
    else round.locked = false;
    if (correct && hadFocus && document.activeElement === document.body) {
      focus(complete ? byId("match-reset") : byId("match-board").querySelector("button:not(:disabled)"));
    }
  }, correct ? 270 : 380);
}

function quizQuestions(type) {
  const candidates = decks[type].map(card => type === "kanji"
    ? { prompt: card.examples[0].text, answer: card.examples[0].reading }
    : { prompt: card.text, answer: card.meaning });
  const distinctPrompts = Array.from(new Map(candidates.map(item => [item.prompt, item])).values());
  const answers = Array.from(new Set(candidates.map(item => item.answer)));
  return shuffled(distinctPrompts).slice(0, QUIZ_LENGTH).map(item => {
    const wrongAnswers = shuffled(answers.filter(answer => answer !== item.answer)).slice(0, 3);
    return { ...item, options: shuffled([item.answer, ...wrongAnswers]) };
  });
}

function renderQuizMenu(moveFocus) {
  const title = element("h2", "", "Шалгалт");
  title.tabIndex = -1;
  const header = element("div", "section-heading");
  header.append(title);
  const panel = element("div", "quiz-card");
  const choices = element("div", "quiz-choices");
  for (const [type, label] of Object.entries(QUIZZES)) {
    choices.append(button(label + " · " + QUIZ_LENGTH + " асуулт", "quiz-choice", () => startQuiz(type)));
  }
  panel.append(element("p", "", "Шалгалтын төрлөө сонгоорой."), choices);
  quizPanel.replaceChildren(header, panel);
  if (moveFocus) focus(title);
}

function startQuiz(type) {
  quiz = { type, questions: quizQuestions(type), index: 0, score: 0, answered: false };
  renderQuestion();
}

function renderQuizResult() {
  const title = element("h2", "", "Шалгалт дууслаа");
  title.tabIndex = -1;
  const panel = element("div", "message-panel");
  const actions = element("div", "quiz-actions");
  actions.append(
    button("Дахин өгөх", "primary-button", () => startQuiz(quiz.type)),
    button("Төрөл сонгох", "text-button", () => renderQuizMenu(true))
  );
  panel.append(title, element("p", "", "Зөв хариулт · " + quiz.score + " / " + quiz.questions.length), actions);
  quizPanel.replaceChildren(panel);
  focus(title);
  recordStudy();
  if (quiz.score / quiz.questions.length >= 0.8) celebrate();
}

function renderQuestion() {
  const question = quiz.questions[quiz.index];
  const header = element("div", "section-heading");
  header.append(
    element("h2", "", QUIZZES[quiz.type]),
    element("span", "session-count", (quiz.index + 1) + " / " + quiz.questions.length)
  );
  const panel = element("div", "quiz-card");
  const prompt = element("h3", "", question.prompt);
  prompt.lang = "ja";
  prompt.tabIndex = -1;
  const hint = quiz.type === "kanji" ? "Энэ үгийг хэрхэн унших вэ?" : "Энэ үгийн монгол утга аль нь вэ?";
  const options = element("div", "quiz-choices");
  const actions = element("div", "quiz-actions");
  const feedback = element("p", "quiz-feedback");
  feedback.setAttribute("role", "status");
  const moreQuestions = quiz.index + 1 < quiz.questions.length;
  const next = button(moreQuestions ? "Дараагийн асуулт" : "Дүнгээ харах", "primary-button", () => {
    if (!quiz.answered) return;
    quiz.index += 1;
    quiz.answered = false;
    if (moreQuestions) renderQuestion();
    else renderQuizResult();
  });
  next.hidden = true;

  const optionButtons = question.options.map((value, index) => {
    const choice = button("", "quiz-choice", () => {
      if (quiz.answered) return;
      quiz.answered = true;
      const correct = value === question.answer;
      if (correct) quiz.score += 1;
      for (const [position, option] of optionButtons.entries()) {
        option.disabled = true;
        if (question.options[position] === question.answer) option.classList.add("correct");
        else if (option === choice) option.classList.add("incorrect");
      }
      if (correct) feedback.textContent = "Зөв!";
      else {
        const answer = element("strong", "", question.answer);
        if (quiz.type === "kanji") answer.lang = "ja";
        feedback.replaceChildren("Зөв хариулт · ", answer);
      }
      next.hidden = false;
      focus(next);
    });
    const marker = element("span", "option-marker", String.fromCharCode(65 + index));
    marker.setAttribute("aria-hidden", "true");
    const answer = element("span", "", value);
    if (quiz.type === "kanji") answer.lang = "ja";
    choice.append(marker, answer);
    return choice;
  });

  options.append(...optionButtons);
  actions.append(feedback, next);
  panel.append(element("p", "", hint), prompt, options, actions);
  quizPanel.replaceChildren(header, panel);
  focus(prompt);
}

function cardPronunciation(card) {
  return card.deck === "vocab" ? card.text : card.reading;
}

const dictionaryTrigger = byId("dictionary-trigger");
const dictionaryDialog = byId("dictionary-dialog");
const dictionarySearch = byId("dictionary-search");
const dictionaryClose = dictionaryDialog?.querySelector(".close-dialog");
const dictionaryGrid = byId("dictionary-grid");
const dictionaryDeck = byId("dictionary-deck");
const dictionaryCount = byId("dictionary-count");
const dictionaryReady = Boolean(dictionaryTrigger && dictionaryDialog && dictionarySearch &&
  dictionaryClose && dictionaryGrid && dictionaryDeck && dictionaryCount);

function normalizeSearch(text) {
  return text.normalize("NFKC").toLowerCase().replace(/[ァ-ヶ]/g, kana =>
    String.fromCharCode(kana.charCodeAt(0) - 0x60)
  );
}

function renderDictionary() {
  if (!decks || !dictionaryReady) return;
  if (activeSpeech && dictionaryDialog.contains(activeSpeech.trigger)) stopSpeech();
  const terms = normalizeSearch(dictionarySearch.value).trim().split(/\s+/).filter(Boolean);
  const cards = decks[selectedDeck].filter(card => {
    const searchable = normalizeSearch([card.text, card.reading, card.romaji, card.meaning].join(" "));
    return terms.every(term => searchable.includes(term));
  });
  dictionaryDeck.textContent = DECKS[selectedDeck];
  dictionaryCount.textContent = cards.length ? cards.length + " карт" : "Тохирох карт олдсонгүй.";

  const entries = cards.map(card => {
    const article = element("article", "dictionary-card");
    const top = element("div", "dictionary-card-top");
    const title = element("h3", "", card.text);
    title.lang = "ja";
    const speaker = button("♪", "sound-button", event => speakJapanese(cardPronunciation(card), event.currentTarget));
    speaker.title = "Дуудлага сонсох";
    speaker.setAttribute("aria-label", card.text + " — дуудлага сонсох");
    top.append(title, speaker);
    article.append(top);

    if (card.reading !== card.text) {
      const reading = element("p", "dictionary-reading", card.reading);
      reading.lang = "ja";
      article.append(reading);
    }
    const saved = progress.get(card.id);
    const label = saved?.grade === "known" ? "Эзэмшсэн" : saved ? "Давтах" : "Шинэ";
    const pill = element("span", "mastery-pill", label);
    pill.classList.toggle("is-known", saved?.grade === "known");
    pill.classList.toggle("is-practiced", Boolean(saved) && saved.grade !== "known");
    article.append(element("p", "", card.meaning), pill);
    return article;
  });
  dictionaryGrid.replaceChildren(...entries);
}

function showDictionary() {
  if (!decks || !dictionaryReady || dictionaryDialog.hasAttribute("open")) return;
  stopSpeech();
  dictionarySearch.value = "";
  renderDictionary();
  dictionaryDialog.hidden = false;
  if (typeof dictionaryDialog.showModal === "function") {
    dictionaryDialog.showModal();
  } else {
    dictionaryDialog.classList.add("fallback-open");
    dictionaryDialog.setAttribute("open", "");
  }
  dictionaryTrigger.setAttribute("aria-expanded", "true");
  focus(dictionaryClose);
}

function resetClosedDictionary() {
  if (dictionaryDialog.hasAttribute("open")) return;
  if (activeSpeech && dictionaryDialog.contains(activeSpeech.trigger)) stopSpeech();
  dictionaryDialog.hidden = true;
  dictionaryTrigger.setAttribute("aria-expanded", "false");
  focus(dictionaryTrigger);
}

function closeDictionary(event) {
  event.preventDefault();
  if (dictionaryDialog.classList.contains("fallback-open")) {
    dictionaryDialog.classList.remove("fallback-open");
    dictionaryDialog.removeAttribute("open");
    resetClosedDictionary();
  } else {
    dictionaryDialog.close();
  }
}

const traceDialog = byId("trace-dialog");
const traceCanvas = byId("trace-canvas");
const traceContext = traceCanvas?.getContext("2d");
let traceTrigger;
let tracePointer;

function clearTracing() {
  tracePointer = undefined;
  traceContext?.clearRect(0, 0, traceCanvas.width, traceCanvas.height);
}

function showTracing(card, trigger) {
  clearTracing();
  byId("trace-guide").textContent = card.text;
  traceTrigger = trigger;
  traceTrigger.setAttribute("aria-expanded", "true");
  traceDialog.showModal();
}

function tracePosition(event) {
  const rect = traceCanvas.getBoundingClientRect();
  return {
    x: (event.clientX - rect.left) * traceCanvas.width / rect.width,
    y: (event.clientY - rect.top) * traceCanvas.height / rect.height
  };
}

traceCanvas?.addEventListener("pointerdown", event => {
  if (!traceContext || event.button !== 0 || tracePointer !== undefined) return;
  tracePointer = event.pointerId;
  traceCanvas.setPointerCapture(event.pointerId);
  const { x, y } = tracePosition(event);
  traceContext.strokeStyle = traceContext.fillStyle = "#5635a6";
  traceContext.lineWidth = 8;
  traceContext.lineCap = traceContext.lineJoin = "round";
  traceContext.beginPath();
  traceContext.arc(x, y, traceContext.lineWidth / 2, 0, Math.PI * 2);
  traceContext.fill();
  traceContext.beginPath();
  traceContext.moveTo(x, y);
});
traceCanvas?.addEventListener("pointermove", event => {
  if (event.pointerId !== tracePointer) return;
  const { x, y } = tracePosition(event);
  traceContext.lineTo(x, y);
  traceContext.stroke();
  traceContext.beginPath();
  traceContext.moveTo(x, y);
});
for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
  traceCanvas?.addEventListener(name, event => {
    if (event.pointerId === tracePointer) tracePointer = undefined;
  });
}

const qrDialog = byId("qr-dialog");
const qrLink = byId("qr-link");
const qrStatus = byId("qr-status");

function showQrCode() {
  if (!qrDialog?.showModal || !qrStatus) return;
  qrStatus.textContent = "";
  qrDialog.showModal();
}

async function copyQrLink() {
  if (!qrLink || !qrStatus) return;
  try {
    await navigator.clipboard.writeText(qrLink.href);
  } catch {
    qrLink.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(qrLink);
    selection.removeAllRanges();
    selection.addRange(range);
    try {
      if (document.execCommand?.("copy")) {
        selection.removeAllRanges();
        qrStatus.textContent = "Холбоосыг хууллаа.";
        return;
      }
    } catch {
      // Leave the link selected for manual copying.
    }
    qrStatus.textContent = "Сонгосон холбоосыг гараар хуулна уу.";
    return;
  }
  qrStatus.textContent = "Холбоосыг хууллаа.";
}

function handleStudyShortcut(event) {
  if (!cardView || event.defaultPrevented || event.repeat || event.isComposing ||
      event.altKey || event.ctrlKey || event.metaKey || document.querySelector("dialog[open]")) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest("input, textarea, select, [contenteditable]")) return;

  if (event.key === " " || event.code === "Space") {
    const control = target?.closest("button, a[href]");
    if (control && !control.matches(".flip-button, .back-button, .deck-tab[aria-selected='true'], .mode-button[aria-pressed='true']")) return;
    event.preventDefault();
    flipCard(!cardView.flipped);
  } else if (/^[123]$/.test(event.key) && cardView.flipped) {
    event.preventDefault();
    gradeCard(cardView.card, GRADES[Number(event.key) - 1]);
  } else if (event.key.toLowerCase() === "a" || event.code === "KeyA") {
    event.preventDefault();
    speakJapanese(cardPronunciation(cardView.card), cardView.speaker);
  }
}

function showLoadError(title, message, retryable) {
  byId("load-title").textContent = title;
  byId("load-message").textContent = message;
  byId("load-message").hidden = false;
  byId("load-retry").hidden = !retryable;
}

async function loadApplication() {
  if (location.protocol === "file:") {
    showLoadError("Вэб хаягаар нээнэ үү", "Картын өгөгдлийг ачаалахын тулд энэ хавтсыг HTTP(S) серверээр ажиллуулаарай.", false);
    return;
  }

  byId("load-title").textContent = "Картуудыг ачаалж байна…";
  byId("load-message").hidden = true;
  byId("load-retry").hidden = true;

  try {
    const [kana, kanji, vocab] = await Promise.all(["kana", "kanji", "vocab"].map(fetchCards));
    const content = {
      hiragana: kana.filter(card => card.deck === "hiragana"),
      katakana: kana.filter(card => card.deck === "katakana"),
      kanji,
      vocab
    };
    if (Object.values(content).some(cards => cards.length === 0)) throw new Error("Empty deck");
    decks = content;
    for (const card of allCards()) {
      const saved = parseProgress(readStorage(CARD_PREFIX + card.id));
      if (saved) progress.set(card.id, saved);
    }
    for (const tab of deckTabs) tab.querySelector("small").textContent = decks[tab.dataset.deck].length + " карт";
    loadPanel.hidden = true;
    progressPanel.hidden = false;
    if (dictionaryReady) dictionaryTrigger.disabled = false;
    showMode("learn");
  } catch (error) {
    console.error(error);
    showLoadError("Картуудыг ачаалж чадсангүй", "Сүлжээний холболтоо шалгаад дахин оролдоорой.", true);
  }
}

const savedTheme = readStorage(THEME_KEY);
applyTheme(savedTheme);
applyEffectsMuted(readStorage(SOUND_KEY) === "1");
loadStudyDays();
renderStudentProgress();
byId("theme-toggle")?.addEventListener("click", () => {
  const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(theme);
  writeStorage(THEME_KEY, theme);
});
byId("sound-toggle")?.addEventListener("click", () => {
  applyEffectsMuted(!effectsMuted);
  writeStorage(SOUND_KEY, effectsMuted ? "1" : "0");
});
byId("match-reset")?.addEventListener("click", () => startMatching(true));
if (dictionaryReady) {
  dictionaryTrigger.addEventListener("click", showDictionary);
  dictionarySearch.addEventListener("input", renderDictionary);
  dictionaryClose.addEventListener("click", closeDictionary);
  dictionaryDialog.addEventListener("close", resetClosedDictionary);
  dictionaryDialog.addEventListener("keydown", event => {
    if (event.key === "Escape" && dictionaryDialog.classList.contains("fallback-open")) closeDictionary(event);
  });
}
byId("trace-clear")?.addEventListener("click", clearTracing);
traceDialog?.addEventListener("close", () => {
  traceTrigger?.setAttribute("aria-expanded", "false");
  traceTrigger = undefined;
  tracePointer = undefined;
});
byId("qr-trigger")?.addEventListener("click", showQrCode);
byId("qr-copy")?.addEventListener("click", copyQrLink);
document.addEventListener("keydown", handleStudyShortcut);
for (const tab of deckTabs) tab.addEventListener("click", () => selectDeck(tab.dataset.deck));
document.querySelector(".deck-tabs").addEventListener("keydown", event => {
  if (!decks) return;
  const index = deckTabs.indexOf(document.activeElement);
  if (index < 0) return;
  const offsets = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
  let nextIndex;
  if (event.key === "Home") nextIndex = 0;
  else if (event.key === "End") nextIndex = deckTabs.length - 1;
  else if (Object.prototype.hasOwnProperty.call(offsets, event.key)) nextIndex = (index + offsets[event.key] + deckTabs.length) % deckTabs.length;
  else return;
  event.preventDefault();
  const next = deckTabs[nextIndex];
  selectDeck(next.dataset.deck);
  focus(next);
});
for (const modeButton of modeButtons) {
  modeButton.addEventListener("click", () => {
    if (mode !== modeButton.dataset.mode || (mode === "review" && session?.queue.length === 0)) {
      showMode(modeButton.dataset.mode);
    }
  });
}
byId("review-shortcut").addEventListener("click", () => showMode("review", true));
byId("load-retry").addEventListener("click", loadApplication);
window.addEventListener("storage", event => {
  if (event.key === THEME_KEY || event.key === null) applyTheme(event.newValue);
  if (event.key === SOUND_KEY || event.key === null) applyEffectsMuted(event.newValue === "1");
  if (event.key === null) {
    progress.clear();
    studyDays.clear();
    bestTimes.clear();
  } else if (event.key.startsWith(CARD_PREFIX)) {
    const id = event.key.slice(CARD_PREFIX.length);
    const updated = parseProgress(event.newValue);
    if (updated) progress.set(id, updated);
    else progress.delete(id);
  } else if (event.key.startsWith(STUDY_PREFIX)) {
    setStudyEvent(event.key, event.newValue !== null);
  } else if (event.key.startsWith(BEST_TIME_PREFIX) && event.newValue === null) {
    bestTimes.delete(event.key.slice(BEST_TIME_PREFIX.length));
  }
  renderProgress();
  renderStudentProgress();
  if (matchRound) byId("match-best").textContent = formatMatchTime(bestMatchTime(matchRound.deck));
  if (dictionaryDialog?.hasAttribute("open") && (event.key === null || event.key.startsWith(CARD_PREFIX))) renderDictionary();
});

function refreshProgress() {
  renderProgress();
  renderStudentProgress();
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshProgress();
});
window.setInterval(refreshProgress, 60_000);

loadApplication();
