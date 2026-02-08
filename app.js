/* Word Forge: offline SPA game logic (no frameworks, no network). */
(function () {
  "use strict";

  var DATA = window.WF_DATA;
  if (!DATA || !DATA.words || !DATA.words.length) throw new Error("WF_DATA missing");

  var STORAGE_KEY = "wordforge.v1";

  // ---------- DOM ----------
  function $(id) {
    var el = document.getElementById(id);
    if (!el) throw new Error("Missing #" + id);
    return el;
  }

  var els = {
    modernWord: $("modernWord"),
    modernGloss: $("modernGloss"),
    questionText: $("questionText"),
    mcArea: $("mcArea"),
    ftArea: $("ftArea"),
    ftInput: $("ftInput"),
    btnSubmit: $("btnSubmit"),
    btnHint: $("btnHint"),
    btnShow: $("btnShow"),
    btnNext: $("btnNext"),
    feedback: $("feedback"),
    chainBox: $("chainBox"),
    pillMode: $("pillMode"),
    pillDepth: $("pillDepth"),
    pillStreak: $("pillStreak"),
    focusText: $("focusText"),
    cognateText: $("cognateText"),
    btnStats: $("btnStats"),
    btnSettings: $("btnSettings"),
    dlgStats: $("dlgStats"),
    dlgSettings: $("dlgSettings"),
    statsBody: $("statsBody"),
    modeMC: $("modeMC"),
    modeFT: $("modeFT"),
    modeMix: $("modeMix"),
    hintStrict: $("hintStrict"),
    hintNormal: $("hintNormal"),
    btnReset: $("btnReset"),
  };

  // ---------- Utils ----------
  function clamp(x, a, b) {
    return Math.max(a, Math.min(b, x));
  }

  function nowMs() {
    return Date.now();
  }

  function fmtPct(x) {
    return Math.round(x * 100) + "%";
  }

  function norm(s) {
    return String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9*\\- ]+/g, "")
      .replace(/\\s+/g, " ")
      .trim();
  }

  function countVowels(s) {
    var m = (norm(s).match(/[aeiouy]/g) || []).length;
    return m;
  }

  // Levenshtein (small, OK for short strings).
  function levenshtein(a, b) {
    a = norm(a);
    b = norm(b);
    var n = a.length,
      m = b.length;
    if (!n) return m;
    if (!m) return n;
    var v0 = new Array(m + 1);
    var v1 = new Array(m + 1);
    for (var i = 0; i <= m; i++) v0[i] = i;
    for (var i2 = 0; i2 < n; i2++) {
      v1[0] = i2 + 1;
      for (var j = 0; j < m; j++) {
        var cost = a[i2] === b[j] ? 0 : 1;
        v1[j + 1] = Math.min(v1[j] + 1, v0[j + 1] + 1, v0[j] + cost);
      }
      var tmp = v0;
      v0 = v1;
      v1 = tmp;
    }
    return v0[m];
  }

  // ---------- RNG ----------
  function XorShift(seed) {
    var x = seed >>> 0 || 0x9e3779b9;
    return function () {
      // xorshift32
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      x >>>= 0;
      return x / 4294967296;
    };
  }

  function pickWeighted(rng, items, weightFn) {
    var total = 0;
    for (var i = 0; i < items.length; i++) total += Math.max(0, weightFn(items[i], i));
    if (total <= 0) return items[(rng() * items.length) | 0];
    var r = rng() * total;
    for (var j = 0; j < items.length; j++) {
      r -= Math.max(0, weightFn(items[j], j));
      if (r <= 0) return items[j];
    }
    return items[items.length - 1];
  }

  // ---------- Tiny "Language Model" (character trigram) ----------
  function TrigramLM(corpus) {
    var counts = Object.create(null);
    var totals = Object.create(null);
    var starts = [];

    function add(text) {
      text = String(text || "").replace(/\\s+/g, " ").trim();
      if (text.length < 6) return;
      starts.push(text.slice(0, 2));
      for (var i = 0; i < text.length - 2; i++) {
        var key = text.slice(i, i + 2);
        var nxt = text[i + 2];
        if (!counts[key]) counts[key] = Object.create(null);
        counts[key][nxt] = (counts[key][nxt] || 0) + 1;
        totals[key] = (totals[key] || 0) + 1;
      }
    }

    for (var i = 0; i < corpus.length; i++) add(corpus[i]);

    function sampleNext(rng, key) {
      var bucket = counts[key];
      if (!bucket) return " ";
      var t = totals[key] || 1;
      var r = rng() * t;
      for (var ch in bucket) {
        r -= bucket[ch];
        if (r <= 0) return ch;
      }
      return " ";
    }

    return {
      generate: function (rng, maxChars) {
        maxChars = maxChars || 140;
        var seed = starts.length ? starts[(rng() * starts.length) | 0] : "Tr";
        var out = seed;
        while (out.length < maxChars) {
          var key = out.slice(out.length - 2);
          out += sampleNext(rng, key);
        }
        // Clean up: stop at a sentence-ish boundary if present.
        var cut = out.search(/[.!?](\\s|$)/);
        if (cut > 30) out = out.slice(0, cut + 1);
        out = out.replace(/\\s+/g, " ").trim();
        return out;
      },
    };
  }

  var lm = TrigramLM(
    DATA.hintCorpus.concat([
      "Try the register: legal and scholarly words often arrive through Old French and Latin.",
      "The target layer is a specific language; match its typical spelling habits.",
      "Cognates are your lantern: compare French, Spanish, German, and Latin forms.",
      "Look for a near-miss spelling; the ancestor is often one or two edits away.",
    ])
  );

  // ---------- State ----------
  function defaultState() {
    return {
      v: 1,
      settings: { mode: "mix", hint: "normal" },
      stats: {
        total: 0,
        correct: 0,
        streak: 0,
        bestStreak: 0,
        emaAcc: 0.65, // start optimistic
        emaMs: 5000,
        depthUnlocked: 1,
        byStage: {},
        byFamily: {},
        mistakes: [], // last 50
        learnedRoots: {},
        word: {}, // per-word stats
        lastWordId: null,
      },
      run: null,
    };
  }

  function loadState() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      var s = JSON.parse(raw);
      if (!s || s.v !== 1) return defaultState();
      // Merge forward safely.
      var d = defaultState();
      d.settings = Object.assign(d.settings, s.settings || {});
      d.stats = Object.assign(d.stats, s.stats || {});
      d.run = s.run || null;
      if (!d.stats.byStage) d.stats.byStage = {};
      if (!d.stats.byFamily) d.stats.byFamily = {};
      if (!d.stats.mistakes) d.stats.mistakes = [];
      if (!d.stats.learnedRoots) d.stats.learnedRoots = {};
      if (!d.stats.word) d.stats.word = {};
      return d;
    } catch (e) {
      return defaultState();
    }
  }

  function saveState(s) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    } catch (e) {
      // ignore
    }
  }

  var state = loadState();

  // ---------- Indices ----------
  var wordById = Object.create(null);
  for (var wi = 0; wi < DATA.words.length; wi++) wordById[DATA.words[wi].id] = DATA.words[wi];

  var formsByStage = Object.create(null); // stage -> [{wordId, form, lang, family}]
  for (var wj = 0; wj < DATA.words.length; wj++) {
    var w = DATA.words[wj];
    for (var k = 1; k < w.chain.length; k++) {
      var link = w.chain[k];
      var st = link.stage || ("S" + k);
      if (!formsByStage[st]) formsByStage[st] = [];
      formsByStage[st].push({ wordId: w.id, form: link.form, lang: link.lang, family: w.family, stage: st });
    }
  }

  function stageStatsBucket(stageKey) {
    var b = state.stats.byStage[stageKey];
    if (!b) b = state.stats.byStage[stageKey] = { a: 1, b: 1, seen: 0 };
    return b;
  }

  function familyStatsBucket(family) {
    var b = state.stats.byFamily[family];
    if (!b) b = state.stats.byFamily[family] = { a: 1, b: 1, seen: 0 };
    return b;
  }

  function updateUnlocks() {
    var acc = state.stats.emaAcc;
    var ms = state.stats.emaMs;
    var t = state.stats.total;
    var depth = 1;
    if (t >= 10 && acc >= 0.72) depth = 2;
    if (t >= 25 && acc >= 0.78 && ms <= 6500) depth = 3;
    if (t >= 45 && acc >= 0.84 && ms <= 6000) depth = 4;
    state.stats.depthUnlocked = depth;
  }

  updateUnlocks();

  // ---------- Adaptive selection ----------
  function wordBucket(id) {
    var b = state.stats.word[id];
    if (!b) b = state.stats.word[id] = { seen: 0, correct: 0, wrong: 0, last: 0, depthMax: 0 };
    return b;
  }

  function confusionScore(stageKey, family) {
    var sb = stageStatsBucket(stageKey);
    var fb = familyStatsBucket(family);
    // Beta posterior mean for success rate; low mean => confusion.
    var sMean = sb.a / (sb.a + sb.b);
    var fMean = fb.a / (fb.a + fb.b);
    var confuse = (1 - sMean) * 0.6 + (1 - fMean) * 0.4;
    return clamp(confuse, 0, 1);
  }

  function pickNextRun(rng) {
    var depthUnlocked = state.stats.depthUnlocked;
    var lastId = state.stats.lastWordId;

    return pickWeighted(rng, DATA.words, function (w) {
      var b = wordBucket(w.id);
      var recencyPenalty = 0;
      var age = Math.max(0, nowMs() - (b.last || 0));
      // Prefer unseen / not-recent. (Age in ms; cap at ~2 hours for weight scaling.)
      var ageScore = clamp(age / (2 * 60 * 60 * 1000), 0, 1);
      var novelty = 1 / (1 + b.seen * 0.45);
      var mastery = (b.correct + 1) / (b.seen + 2); // 0..1
      var need = 1 - mastery;

      // Target the most difficult unlocked stage for this word that exists.
      var maxIdx = Math.min(depthUnlocked, w.chain.length - 1);
      var targetLink = w.chain[maxIdx] || w.chain[1];
      var stageKey = targetLink.stage || "ME";
      var confuse = confusionScore(stageKey, w.family);

      // Avoid immediate repeats unless the deck is small.
      if (w.id === lastId && DATA.words.length > 12) recencyPenalty = 0.25;

      // Preference: if a family is going well (higher mean), it gets a gentle boost (people tend to like success).
      var fb = familyStatsBucket(w.family);
      var fMean = fb.a / (fb.a + fb.b);
      var affinity = 0.85 + 0.35 * (fMean - 0.5); // ~0.675..1.025

      var weight =
        0.35 +
        0.85 * novelty +
        0.55 * need +
        0.45 * ageScore +
        0.75 * confuse +
        0.15 * affinity;

      return Math.max(0.01, weight - recencyPenalty);
    });
  }

  function pickMode(rng) {
    var mode = state.settings.mode;
    if (mode === "mc" || mode === "ft") return mode;
    // Mix: adapt to accuracy/speed. If accurate and fast, bias to free-text.
    var acc = state.stats.emaAcc;
    var ms = state.stats.emaMs;
    var pText = clamp(0.15 + (acc - 0.65) * 0.75 + (5200 - ms) / 12000, 0.1, 0.8);
    return rng() < pText ? "ft" : "mc";
  }

  function optionCountForDifficulty() {
    var acc = state.stats.emaAcc;
    var ms = state.stats.emaMs;
    var skill = clamp((acc - 0.55) * 1.4 + (6500 - ms) / 9000, 0, 1);
    // 3..6
    return 3 + Math.round(skill * 3);
  }

  // ---------- Question construction ----------
  function buildQuestion(rng) {
    updateUnlocks();

    var run = state.run;
    var depthUnlocked = state.stats.depthUnlocked;

    // Continue current word if possible (stepwise chain).
    if (run) {
      var w0 = wordById[run.wordId];
      if (!w0) run = null;
      else {
        var maxIdx0 = Math.min(depthUnlocked, w0.chain.length - 1);
        if (run.nextIndex < 1) run.nextIndex = 1;
        if (run.nextIndex > maxIdx0) run = null;
      }
    }

    if (!run) {
      var picked = pickNextRun(rng);
      run = {
        wordId: picked.id,
        nextIndex: 1,
        hintLevel: 0,
        startedAt: nowMs(),
        mode: pickMode(rng),
      };
      state.run = run;
      state.stats.lastWordId = picked.id;
    } else {
      // Refresh mode adaptively per question.
      run.mode = pickMode(rng);
    }

    var word = wordById[run.wordId];
    var nextLink = word.chain[run.nextIndex];
    var prevLink = word.chain[run.nextIndex - 1];
    var stageKey = nextLink.stage || ("S" + run.nextIndex);

    var opts = null;
    if (run.mode === "mc") {
      var nOpts = optionCountForDifficulty();
      opts = buildOptions(rng, word, stageKey, nextLink.form, nOpts);
    }

    return {
      wordId: word.id,
      word: word,
      mode: run.mode,
      nextIndex: run.nextIndex,
      stageKey: stageKey,
      prev: prevLink,
      target: nextLink,
      options: opts,
      startedAt: nowMs(),
    };
  }

  function buildOptions(rng, word, stageKey, correctForm, nOpts) {
    var pool = (formsByStage[stageKey] || []).slice();
    // If stage pool is thin (e.g. GRC), allow borrowing from neighboring learned layers.
    if (pool.length < nOpts + 2) {
      var backup = [];
      for (var st in formsByStage) backup = backup.concat(formsByStage[st]);
      pool = backup;
    }

    // Rank distractors by rough similarity (length, vowel count, first letter).
    var cf = norm(correctForm);
    var cFirst = cf[0] || "";
    var cLen = cf.length;
    var cV = countVowels(cf);

    function simScore(item) {
      var f = norm(item.form);
      if (!f) return 0;
      var s = 0;
      s += 1 - clamp(Math.abs(f.length - cLen) / 10, 0, 1);
      s += 1 - clamp(Math.abs(countVowels(f) - cV) / 6, 0, 1);
      if (f[0] === cFirst) s += 0.65;
      if (item.family === word.family) s += 0.35;
      // Mild penalty if it's the same word in pool.
      if (item.wordId === word.id) s -= 0.9;
      return s;
    }

    pool.sort(function (a, b) {
      return simScore(b) - simScore(a);
    });

    // Sample from the top band with randomness.
    var band = pool.slice(0, Math.min(pool.length, 28));
    var picked = [];
    var used = Object.create(null);
    used[norm(correctForm)] = true;

    while (picked.length < nOpts - 1 && band.length) {
      var it = band[(rng() * band.length) | 0];
      band.splice(band.indexOf(it), 1);
      var key = norm(it.form);
      if (!key || used[key]) continue;
      used[key] = true;
      picked.push(it.form);
    }

    var options = picked.concat([correctForm]);
    // Shuffle.
    for (var i = options.length - 1; i > 0; i--) {
      var j = (rng() * (i + 1)) | 0;
      var tmp = options[i];
      options[i] = options[j];
      options[j] = tmp;
    }
    return options;
  }

  // ---------- Rendering ----------
  var rng = XorShift((nowMs() ^ 0x5bf03635) >>> 0);
  var currentQ = null;
  var locked = false; // prevent double answers

  function setFeedback(kind, text) {
    els.feedback.className = "feedback" + (kind ? " " + kind : "");
    els.feedback.textContent = text || "";
  }

  function setChainVisible(show) {
    if (show) els.chainBox.classList.add("show");
    else els.chainBox.classList.remove("show");
  }

  function renderChain(word) {
    var html = "";
    for (var i = 0; i < word.chain.length; i++) {
      var link = word.chain[i];
      html +=
        '<span class="seg"><span class="lang">' +
        esc(link.lang) +
        "</span> " +
        '<span class="form">' +
        esc(link.form) +
        "</span></span>";
    }
    els.chainBox.innerHTML = html;
  }

  function renderSide(word) {
    var roots = (word.roots || []).slice(0, 4);
    els.focusText.textContent = roots.length ? roots.join(" | ") : "-";
    var cogs = word.cognates || [];
    if (!cogs.length) {
      els.cognateText.textContent = "-";
      return;
    }
    els.cognateText.innerHTML = cogs
      .slice(0, 4)
      .map(function (c) {
        return '<span class="seg"><span class="lang">' + esc(c.lang) + "</span> " + esc(c.word) + "</span>";
      })
      .join(" ");
  }

  function renderQuestion(q) {
    currentQ = q;
    locked = false;
    setFeedback("", "");
    setChainVisible(false);

    els.modernWord.textContent = q.word.modern;
    els.modernGloss.textContent = q.word.gloss ? " " + q.word.gloss : "";

    var targetLang = q.target.lang;
    var prevLang = q.prev ? q.prev.lang : "Modern English";

    els.questionText.textContent =
      "Which " + targetLang + " form is one step deeper than " + prevLang + "?";

    els.pillMode.textContent = q.mode === "ft" ? "Free-text" : "Multiple choice";
    els.pillDepth.textContent = "Depth " + state.stats.depthUnlocked;
    els.pillStreak.textContent = "Streak " + state.stats.streak;

    renderSide(q.word);
    renderChain(q.word);

    if (q.mode === "mc") {
      els.ftArea.classList.add("hidden");
      els.mcArea.classList.remove("hidden");
      renderOptions(q);
    } else {
      els.mcArea.classList.add("hidden");
      els.ftArea.classList.remove("hidden");
      els.ftInput.value = "";
      els.ftInput.focus();
    }
  }

  function renderOptions(q) {
    els.mcArea.innerHTML = "";
    var opts = q.options || [];
    for (var i = 0; i < opts.length; i++) {
      (function (idx) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "opt";
        btn.dataset.value = opts[idx];
        btn.innerHTML =
          '<div class="optTop"><div class="optMain">' +
          esc(opts[idx]) +
          '</div><div class="kbd">' +
          (idx + 1) +
          "</div></div>" +
          '<div class="optMeta">' +
          esc(q.target.lang) +
          "</div>";
        btn.addEventListener("click", function () {
          answer(opts[idx]);
        });
        els.mcArea.appendChild(btn);
      })(i);
    }
    // Focus first option for keyboard.
    var first = els.mcArea.querySelector("button");
    if (first) first.focus();
  }

  function esc(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/\"/g, "&quot;");
  }

  // ---------- Hints ----------
  function generateHint(rng, q) {
    var strict = state.settings.hint === "strict";
    var stageKey = q.stageKey;
    var word = q.word;
    var target = q.target;
    var cf = norm(target.form);
    var first = cf[0] || "";
    var len = cf.length;
    var vowels = countVowels(cf);

    // Decide hint style based on confusion.
    var confuse = confusionScore(stageKey, word.family);
    var level = state.run ? state.run.hintLevel || 0 : 0;
    var extraDirect = confuse > 0.55 || level >= 2;

    var ruleBits = [];
    if (stageKey === "OF") ruleBits.push("Think Old French spelling patterns: -age, -tion, -e endings.");
    if (stageKey === "ME") ruleBits.push("Middle English often keeps French forms but with flexible spelling.");
    if (stageKey === "LAT") ruleBits.push("Latin forms can look more regular; scan for -us, -a, -io, -tas.");
    if (stageKey === "OE") ruleBits.push("Old English tends to be shorter and more Germanic in feel.");
    if (stageKey === "PGMC") ruleBits.push("Proto-Germanic is reconstructed: an asterisk and a compact form.");
    if (stageKey === "PIE") ruleBits.push("PIE is reconstructed: *root-like forms, broad meanings.");
    if (stageKey === "GRC") ruleBits.push("Greek loans often preserve ph, ch, or -ia/-os patterns via Latin.");

    // Use the trigram LM to add a natural-sounding nudge.
    var lmLine = lm.generate(rng, 160);

    var hintBits = [];
    hintBits.push(ruleBits.length ? ruleBits[(rng() * ruleBits.length) | 0] : "Follow the spelling trail.");
    hintBits.push(lmLine);

    // Add a controlled clue (strictness governs how much).
    if (!strict) {
      if (extraDirect || level >= 1) hintBits.push("Length clue: about " + len + " characters; ~" + vowels + " vowels.");
      if (extraDirect || level >= 2) hintBits.push("Initial clue: starts with '" + first + "'.");
    } else {
      if (extraDirect && level >= 2) hintBits.push("Initial clue: starts with '" + first + "'.");
    }

    // Cognate nudge (never the answer).
    if (word.cognates && word.cognates.length) {
      var c = word.cognates[(rng() * word.cognates.length) | 0];
      hintBits.push("Cognate lantern: compare " + c.lang + " " + c.word + " to the target layer.");
    }

    // Roots can help without giving away form.
    if (word.roots && word.roots.length && level >= 1) {
      var r = word.roots[(rng() * word.roots.length) | 0];
      hintBits.push("Root theme: " + r + ".");
    }

    // Keep it tight.
    var text = hintBits
      .filter(Boolean)
      .join(" ")
      .replace(/\\s+/g, " ")
      .trim();
    return text;
  }

  // ---------- Answering ----------
  function isCorrectFreeText(input, correctForm) {
    var a = norm(input);
    var b = norm(correctForm);
    if (!a || !b) return false;
    if (a === b) return true;
    var d = levenshtein(a, b);
    var tol = b.length <= 5 ? 1 : b.length <= 10 ? 2 : 3;
    return d <= tol;
  }

  function answer(value) {
    if (!currentQ || locked) return;
    locked = true;

    var run = state.run;
    var word = currentQ.word;
    var correct = currentQ.target.form;
    var ok = false;
    var input = value;

    if (currentQ.mode === "mc") {
      ok = norm(value) === norm(correct);
    } else {
      input = els.ftInput.value;
      ok = isCorrectFreeText(input, correct);
    }

    var ms = Math.max(250, nowMs() - currentQ.startedAt);

    // Update global stats (EMA).
    state.stats.total += 1;
    if (ok) state.stats.correct += 1;
    var alpha = 0.08;
    var instAcc = ok ? 1 : 0;
    state.stats.emaAcc = (1 - alpha) * state.stats.emaAcc + alpha * instAcc;
    state.stats.emaMs = (1 - alpha) * state.stats.emaMs + alpha * ms;

    // Update Beta-style buckets (stage, family).
    var sb = stageStatsBucket(currentQ.stageKey);
    var fb = familyStatsBucket(word.family);
    sb.seen += 1;
    fb.seen += 1;
    if (ok) {
      sb.a += 1;
      fb.a += 1;
    } else {
      sb.b += 1;
      fb.b += 1;
    }

    // Per-word stats.
    var wb = wordBucket(word.id);
    wb.seen += 1;
    wb.last = nowMs();
    if (ok) wb.correct += 1;
    else wb.wrong += 1;

    if (ok) {
      state.stats.streak += 1;
      state.stats.bestStreak = Math.max(state.stats.bestStreak, state.stats.streak);
    } else {
      state.stats.streak = 0;
    }

    // Mistake history (for confusion and personalization).
    if (!ok) {
      state.stats.mistakes.unshift({
        t: nowMs(),
        wordId: word.id,
        stage: currentQ.stageKey,
        input: String(input || "").slice(0, 40),
        correct: correct,
        ms: ms,
      });
      if (state.stats.mistakes.length > 50) state.stats.mistakes.length = 50;
    }

    // Reveal feedback.
    if (ok) {
      setFeedback("good", "Correct. " + currentQ.target.lang + " " + correct + ".");
      // Advance deeper within this word, if allowed.
      if (run) {
        run.nextIndex += 1;
        run.hintLevel = 0;
      }
      wb.depthMax = Math.max(wb.depthMax || 0, currentQ.nextIndex);

      // If we completed the word chain (or reached unlock limit), learn roots.
      updateUnlocks();
      var maxIdx = Math.min(state.stats.depthUnlocked, word.chain.length - 1);
      if (run && run.nextIndex > maxIdx) {
        learnRoots(word);
        state.run = null;
      }
    } else {
      setFeedback("bad", "Not quite. Correct was: " + correct + ".");
      // After a miss, keep same step, but increase hint level and prefer MC next.
      if (run) {
        run.hintLevel = Math.min(4, (run.hintLevel || 0) + 1);
        if (state.settings.mode === "mix") run.mode = "mc";
      }
    }

    saveState(state);
    refreshPills();
  }

  function learnRoots(word) {
    var roots = word.roots || [];
    for (var i = 0; i < roots.length; i++) {
      var r = String(roots[i]);
      if (!r) continue;
      var b = state.stats.learnedRoots[r];
      if (!b) b = state.stats.learnedRoots[r] = { count: 0, last: 0 };
      b.count += 1;
      b.last = nowMs();
    }
  }

  // ---------- Stats / Settings ----------
  function refreshPills() {
    els.pillDepth.textContent = "Depth " + state.stats.depthUnlocked;
    els.pillStreak.textContent = "Streak " + state.stats.streak;
  }

  function openDialog(dlg) {
    if (typeof dlg.showModal === "function") dlg.showModal();
    else dlg.setAttribute("open", "open");
  }
  function closeDialog(dlg) {
    if (typeof dlg.close === "function") dlg.close();
    else dlg.removeAttribute("open");
  }

  function computeConfusions() {
    var rows = [];
    for (var st in state.stats.byStage) {
      var b = state.stats.byStage[st];
      if (!b || (b.seen || 0) < 4) continue;
      var mean = b.a / (b.a + b.b);
      rows.push({ k: st, mean: mean, seen: b.seen });
    }
    rows.sort(function (a, b) {
      return a.mean - b.mean;
    });
    return rows.slice(0, 5);
  }

  function renderStats() {
    var t = state.stats.total || 0;
    var c = state.stats.correct || 0;
    var acc = t ? c / t : 0;
    var conf = computeConfusions();
    var rootsCount = Object.keys(state.stats.learnedRoots || {}).length;
    var recent = (state.stats.mistakes || []).slice(0, 8);

    var html = "";
    html += "<div><b>Total</b>: " + t + " &nbsp; <b>Accuracy</b>: " + fmtPct(acc) + "</div>";
    html +=
      "<div><b>Streak</b>: " +
      state.stats.streak +
      " (best " +
      state.stats.bestStreak +
      ") &nbsp; <b>Avg speed</b>: ~" +
      Math.round(state.stats.emaMs / 100) / 10 +
      "s</div>";
    html += "<div><b>Unlocked depth</b>: " + state.stats.depthUnlocked + "</div>";
    html += "<div><b>Learned roots</b>: " + rootsCount + "</div>";

    if (conf.length) {
      html += "<hr style='border:none;border-top:1px solid rgba(42,52,70,.45);margin:12px 0'/>";
      html += "<div><b>Confusion zones</b> (practice targets)</div>";
      html += "<ul>";
      for (var i = 0; i < conf.length; i++) {
        html +=
          "<li><span class='mono'>" +
          esc(conf[i].k) +
          "</span> success ~" +
          fmtPct(conf[i].mean) +
          " (" +
          conf[i].seen +
          " attempts)</li>";
      }
      html += "</ul>";
    }

    if (recent.length) {
      html += "<hr style='border:none;border-top:1px solid rgba(42,52,70,.45);margin:12px 0'/>";
      html += "<div><b>Recent misses</b></div>";
      html += "<ul>";
      for (var j = 0; j < recent.length; j++) {
        var m = recent[j];
        html +=
          "<li><span class='mono'>" +
          esc(m.wordId) +
          "</span> " +
          esc(m.stage) +
          " -> " +
          esc(m.correct) +
          " (you: " +
          esc(m.input || "-") +
          ")</li>";
      }
      html += "</ul>";
    }

    els.statsBody.innerHTML = html;
  }

  function setSeg(onBtn, offBtn1, offBtn2) {
    if (onBtn) onBtn.classList.add("on");
    if (offBtn1) offBtn1.classList.remove("on");
    if (offBtn2) offBtn2.classList.remove("on");
  }

  function renderSettings() {
    var m = state.settings.mode;
    setSeg(els.modeMC, els.modeFT, els.modeMix);
    if (m === "mc") setSeg(els.modeMC, els.modeFT, els.modeMix);
    else if (m === "ft") setSeg(els.modeFT, els.modeMC, els.modeMix);
    else setSeg(els.modeMix, els.modeMC, els.modeFT);

    var h = state.settings.hint;
    if (h === "strict") setSeg(els.hintStrict, els.hintNormal, null);
    else setSeg(els.hintNormal, els.hintStrict, null);
  }

  // ---------- Wiring ----------
  function next() {
    var q = buildQuestion(rng);
    renderQuestion(q);
    saveState(state);
  }

  els.btnNext.addEventListener("click", function () {
    next();
  });

  els.btnHint.addEventListener("click", function () {
    if (!currentQ) return;
    if (!state.run) state.run = { wordId: currentQ.wordId, nextIndex: currentQ.nextIndex, hintLevel: 0 };
    state.run.hintLevel = Math.min(4, (state.run.hintLevel || 0) + 1);
    var hint = generateHint(rng, currentQ);
    setFeedback("warn", hint);
    saveState(state);
  });

  els.btnShow.addEventListener("click", function () {
    if (!currentQ) return;
    var show = !els.chainBox.classList.contains("show");
    setChainVisible(show);
    if (show) setFeedback("", "Chain shown for study.");
  });

  els.btnSubmit.addEventListener("click", function () {
    answer(null);
  });

  els.ftInput.addEventListener("keydown", function (e) {
    if (e.key === "Enter") {
      e.preventDefault();
      answer(null);
    }
  });

  // Dialog close buttons
  document.addEventListener("click", function (e) {
    var t = e.target;
    if (!t) return;
    if (t && t.matches && t.matches("[data-close]")) {
      var dlg = t.closest("dialog");
      if (dlg) closeDialog(dlg);
    }
  });

  els.btnStats.addEventListener("click", function () {
    renderStats();
    openDialog(els.dlgStats);
  });

  els.btnSettings.addEventListener("click", function () {
    renderSettings();
    openDialog(els.dlgSettings);
  });

  els.modeMC.addEventListener("click", function () {
    state.settings.mode = "mc";
    renderSettings();
    saveState(state);
    refreshPills();
    next();
  });
  els.modeFT.addEventListener("click", function () {
    state.settings.mode = "ft";
    renderSettings();
    saveState(state);
    refreshPills();
    next();
  });
  els.modeMix.addEventListener("click", function () {
    state.settings.mode = "mix";
    renderSettings();
    saveState(state);
    refreshPills();
    next();
  });

  els.hintStrict.addEventListener("click", function () {
    state.settings.hint = "strict";
    renderSettings();
    saveState(state);
  });
  els.hintNormal.addEventListener("click", function () {
    state.settings.hint = "normal";
    renderSettings();
    saveState(state);
  });

  els.btnReset.addEventListener("click", function () {
    localStorage.removeItem(STORAGE_KEY);
    state = defaultState();
    saveState(state);
    setFeedback("", "Reset complete.");
    next();
  });

  // Keyboard shortcuts
  document.addEventListener("keydown", function (e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    var key = e.key;
    if (key === "Escape") {
      if (els.dlgStats.open) closeDialog(els.dlgStats);
      if (els.dlgSettings.open) closeDialog(els.dlgSettings);
      return;
    }
    if (key === "n" || key === "N") return els.btnNext.click();
    if (key === "h" || key === "H") return els.btnHint.click();
    if (key === "c" || key === "C") return els.btnShow.click();
    if (key === "s" || key === "S") return els.btnStats.click();
    if (key === "g" || key === "G") return els.btnSettings.click();

    // Options 1..6
    var d = key.charCodeAt(0) - 49;
    if (d >= 0 && d <= 5 && currentQ && currentQ.mode === "mc") {
      var opts = currentQ.options || [];
      if (d < opts.length) answer(opts[d]);
    }
  });

  // ---------- Boot ----------
  next();
})();
