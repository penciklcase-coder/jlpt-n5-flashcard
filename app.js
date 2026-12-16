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
const DAY = 24 * 60 * 60 * 1000;
const INTERVALS = [1, 3, 7, 14, 30];
const QUIZ_LENGTH = 10;
const GRADES = ["again", "hard", "known"];
const TTS_URL = "https://dict.youdao.com/dictvoice?audio=";
const SPEECH_START_TIMEOUT = 3000;

const byId = id => document.getElementById(id);
const deckTabs = Array.from(document.querySelectorAll(".deck-tab"));
const modeButtons = Array.from(document.querySelectorAll(".mode-button"));
const flashPanel = byId("flash-panel");
const quizPanel = byId("quiz-panel");
const loadPanel = byId("load-panel");
const progressPanel = byId("progress-panel");
const progress = new Map();

let decks;
let mode = "learn";
let selectedDeck = "hiragana";
let session;
let quiz;
let cardView;
let activeSpeech;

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
  document.querySelector('meta[name="theme-color"]').content = dark ? "#191623" : "#f8f7fc";
  const toggle = byId("theme-toggle");
  toggle.setAttribute("aria-pressed", String(dark));
  toggle.querySelector(".theme-icon").textContent = dark ? "☀" : "☾";
  toggle.querySelector(".theme-name").textContent = dark ? "Гэрэлтэй горим" : "Харанхуй горим";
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
  for (const item of deckTabs) {
    const selected = selectedDeck === item.dataset.deck;
    item.setAttribute("aria-selected", String(selected));
    item.tabIndex = selected ? 0 : -1;
  }
  flashPanel.setAttribute("aria-labelledby", "deck-" + selectedDeck);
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
  if (!decks) return;
  stopSpeech();
  mode = nextMode;
  updateNavigation();
  flashPanel.hidden = mode === "quiz";
  quizPanel.hidden = mode !== "quiz";

  if (mode === "quiz") {
    cardView = undefined;
    quiz = undefined;
    renderQuizMenu(moveFocus);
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
  renderFlash(true);
  renderProgress();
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
  }
  if (isVocabulary) find(".examples-heading").textContent = "Хэрэглээний жишээ";
  find(".examples").append(...card.examples.map(example => renderExample(example, isVocabulary)));

  find(".main-sound").addEventListener("click", event => {
    speakJapanese(isVocabulary ? card.text : card.reading, event.currentTarget);
  });
  flipButton.addEventListener("click", () => flipCard(true));
  backButton.addEventListener("click", () => flipCard(false));
  front.addEventListener("click", event => {
    if (!event.target.closest("button")) flipCard(true);
  });
  for (const rating of frame.querySelectorAll(".grade-button")) {
    rating.addEventListener("click", () => gradeCard(card, rating.dataset.grade));
  }

  cardView = {
    flipped: false, inner: find(".flip-inner"), grading: find(".grading"),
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
    showMode("learn");
  } catch (error) {
    console.error(error);
    showLoadError("Картуудыг ачаалж чадсангүй", "Сүлжээний холболтоо шалгаад дахин оролдоорой.", true);
  }
}

const savedTheme = readStorage(THEME_KEY);
applyTheme(savedTheme);
byId("theme-toggle").addEventListener("click", () => {
  const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(theme);
  writeStorage(THEME_KEY, theme);
});
for (const tab of deckTabs) tab.addEventListener("click", () => selectDeck(tab.dataset.deck));
document.querySelector(".deck-tabs").addEventListener("keydown", event => {
  if (!decks) return;
  const index = deckTabs.indexOf(document.activeElement);
  if (index < 0) return;
  const offsets = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
  let nextIndex;
  if (event.key === "Home") nextIndex = 0;
  else if (event.key === "End") nextIndex = deckTabs.length - 1;
  else if (Object.hasOwn(offsets, event.key)) nextIndex = (index + offsets[event.key] + deckTabs.length) % deckTabs.length;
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
  if (!decks) return;
  if (event.key === null) progress.clear();
  else if (event.key.startsWith(CARD_PREFIX)) {
    const id = event.key.slice(CARD_PREFIX.length);
    const updated = parseProgress(event.newValue);
    if (updated) progress.set(id, updated);
    else progress.delete(id);
  }
  renderProgress();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) renderProgress();
});
window.setInterval(renderProgress, 60_000);

loadApplication();
