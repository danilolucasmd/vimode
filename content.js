// vimode's content script: the keys, the modes and the status bar.
//
// Modes work the way Vimium's do. Normal mode runs the keymap. Insert mode
// passes every key to the page, and there are two ways into it: focusing
// something editable, or `i` (enterInsertMode). Escape leaves either one, and
// leaving a focused field means blurring it. Keys the keymap does not know go
// to the page in normal mode too, so a site's own shortcuts still work.
//
// Runs in every frame, since the focused element may be in any of them (the
// manifest also matches about:blank and origin-less frames, which is where
// Google Docs puts its typing target). Each frame handles its own keys. The
// status bar is drawn by the top frame only, so subframes report their mode
// to it with postMessage, which crosses origins and needs no background
// worker to relay.

(async () => {
	// A frame with no address of its own (about:blank, srcdoc, blob:) goes by its creator's origin.
	const pageUrl = /^(about|blob|data):/.test(location.protocol) && self.origin !== "null" ? self.origin + "/" : location.href;
	const { config: stored } = await chrome.storage.local.get("config");
	if (stored && vimodeExcluded(stored.exclude, pageUrl)) return;

	const TAG = "vimode:v1";
	const isTop = window === window.top;

	// ---- config -----------------------------------------------------------

	let keymap = {};
	let prefixes = new Set();
	let settings = { ...VIMODE_DEFAULT_SETTINGS };
	// style.css from beside the config, for the hints.
	let userCss = "";

	function loadConfig(config) {
		if (!config) return;
		keymap = { ...(config.keymap || {}) };
		// A way back from any config: when nothing maps the command line, `:`
		// does (if it is free), so :importConfig and :importDefaults are
		// always reachable. This also covers the time before the defaults are
		// stored on install.
		if (!Object.values(keymap).includes("enterCommandMode") && !(":" in keymap)) {
			keymap[":"] = "enterCommandMode";
		}
		userCss = config.css || "";
		if (hintStyle) hintStyle.textContent = HINT_CSS + userCss;
		settings = { ...VIMODE_DEFAULT_SETTINGS, ...(config.settings || {}) };
		prefixes = new Set();
		for (const keys of Object.keys(keymap)) {
			const tokens = keys.split(" ");
			for (let i = 1; i < tokens.length; i++) prefixes.add(tokens.slice(0, i).join(" "));
		}
	}
	chrome.storage.local.get("config").then(({ config }) => {
		loadConfig(config || {});
		// The settings arrive after the page may have focused a field
		// (Google Docs focuses its editor first thing), so grabBackFocus is
		// applied now too, not only to focus that comes later.
		grabBack();
	});
	chrome.storage.onChanged.addListener((changes, area) => {
		if (area === "local" && changes.config) loadConfig(changes.config.newValue);
	});

	// ---- what is editable ---------------------------------------------------

	const TEXT_INPUTS = new Set([
		"text", "search", "email", "url", "tel", "password", "number",
		"date", "datetime-local", "month", "time", "week", "",
	]);

	// The focused element, through any open shadow roots.
	function deepActive() {
		let el = document.activeElement;
		while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
		return el;
	}

	function editable(el) {
		if (!el) return false;
		if (el.isContentEditable) return true;
		if (el.tagName === "TEXTAREA") return !el.readOnly && !el.disabled;
		if (el.tagName === "SELECT") return !el.disabled;
		if (el.tagName === "INPUT") {
			return TEXT_INPUTS.has((el.getAttribute("type") || "").toLowerCase())
				&& !el.readOnly && !el.disabled;
		}
		return false;
	}

	// ---- modes ----------------------------------------------------------------

	// `i` mode, this frame's own. Focus-driven insert mode is read off the DOM
	// whenever it is needed, so there is nothing to keep in sync for it.
	let insertMode = false;
	let pending = [];
	let count = "";

	const insertNow = () => insertMode || editable(deepActive());

	// grabBackFocus: a page that focuses a field on load (a search box,
	// Google Docs' editor) would otherwise start in insert mode and swallow
	// the first keys meant for the keymap. Until the user has pressed a key or
	// clicked, such a focus is undone.
	let userActed = false;
	window.addEventListener("mousedown", () => markActed(), true);
	window.addEventListener("focusin", (e) => {
		if (!userActed && settings.grabBackFocus && editable(e.target)) e.target.blur();
	}, true);

	function grabBack() {
		const el = deepActive();
		if (!userActed && settings.grabBackFocus && editable(el)) el.blur();
	}

	// ---- the tab's mode, across frames ------------------------------------------
	//
	// Insert mode belongs to the tab, not the frame a key was pressed in:
	// Google Docs takes `i` in the top frame and then moves focus into its
	// hidden typing frame, so Escape lands in a different frame from the one
	// that set the mode. So Escape anywhere leaves insert mode everywhere, the
	// top frame tells the others whether the tab is in insert mode
	// (tabInsert), and the first key or click anywhere counts as the user
	// acting in every frame, for grabBackFocus. Subframes tell the top frame,
	// which passes it on to all of them.
	let tabInsert = false;

	function toTab(msg) {
		if (isTop) {
			if (msg.leaveInsert) insertMode = false;
			if (msg.acted) userActed = true;
			toFrames(msg);
		} else {
			window.top.postMessage({ [TAG]: msg }, "*");
		}
	}

	// Filled in by the top frame, which knows every subframe from its reports.
	let toFrames = () => {};

	function markActed() {
		if (userActed) return;
		userActed = true;
		toTab({ acted: true });
	}

	if (!isTop) {
		window.addEventListener("message", (e) => {
			if (e.source !== window.top) return;
			const msg = e.data && typeof e.data === "object" ? e.data[TAG] : undefined;
			if (!msg || typeof msg !== "object") return;
			if (msg.leaveInsert) insertMode = false;
			if (msg.acted) userActed = true;
			if (typeof msg.tabInsert === "boolean") tabInsert = msg.tabInsert;
			if (msg.leaveInsert) changed();
		});
	}

	// ---- keys -------------------------------------------------------------------

	const NAMED = {
		" ": "space", ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up",
		ArrowDown: "down", Enter: "enter", Backspace: "backspace", Tab: "tab",
		Escape: "esc", Delete: "delete", Home: "home", End: "end",
		PageUp: "pageup", PageDown: "pagedown", Insert: "insert",
	};

	// A keydown as a keymap token: "j", "G", "<c-o>", "<a-p>", "<s-left>".
	// Shift is part of a printed character ("G", "$"), so it is only written
	// out for named keys.
	function token(e) {
		if (["Shift", "Control", "Alt", "Meta", "CapsLock", "Dead"].includes(e.key)) return null;
		let key = NAMED[e.key] || (/^F\d+$/.test(e.key) ? e.key.toLowerCase() : e.key);
		if (key.length > 1 && !NAMED[e.key] && !/^f\d+$/.test(key)) return null;
		const mods = [];
		if (e.altKey) mods.push("a");
		if (e.ctrlKey) mods.push("c");
		if (e.metaKey) mods.push("m");
		if (e.shiftKey && key.length > 1) mods.push("s");
		return mods.length || key.length > 1 ? `<${[...mods, key].join("-")}>` : key;
	}

	// A key Vimode acts on is kept from the page, and so is its release: a
	// keyup on its own is enough for some pages to act (Google Docs refocuses
	// its editor on one, which is insert mode right after Escape left it).
	const swallowed = new Set();
	let afterSwallowedKeyup = () => {};

	function swallow(e) {
		e.preventDefault();
		e.stopImmediatePropagation();
		if (e.type === "keydown") swallowed.add(e.code);
	}

	window.addEventListener("keyup", (e) => {
		if (holdKey && e.code === holdKey) releaseHold();
		if (!swallowed.delete(e.code)) return;
		e.preventDefault();
		e.stopImmediatePropagation();
		afterSwallowedKeyup(e);
	}, true);
	// A key let go while this window had lost focus never comes back here.
	window.addEventListener("blur", () => {
		swallowed.clear();
		if (holdKey) releaseHold();
	});

	function reset() {
		pending = [];
		count = "";
	}

	function onKeydown(e) {
		// Only keys really pressed: Google Docs re-sends what is typed in its
		// editor to the top page as synthetic events, which would run the
		// keymap on text being typed.
		if (!e.isTrusted) return;
		// A held scroll key glides on its own until released; the system's
		// repeats would only add to it.
		if (e.repeat && holdKey && e.code === holdKey) {
			swallow(e);
			return;
		}
		if (e.isComposing) return;
		if (commandKey(e)) return;
		if (helpKey(e)) return;
		if (hintMode) {
			hintKeydown(e);
			return;
		}
		if (cycleInputs(e)) return;
		markActed();
		const t = token(e);
		if (!t) return;

		if (t === "<esc>") {
			const field = editable(deepActive()) ? deepActive() : null;
			if (insertMode || field || tabInsert) {
				insertMode = false;
				if (field) field.blur();
				swallow(e);
				toTab({ leaveInsert: true });
			} else if (pending.length || count) {
				reset();
				swallow(e);
			} else if (findEscape()) {
				swallow(e);
			}
			changed();
			return;
		}
		if (insertNow()) return;

		// A count: digits before a command, as in 5j. A leading 0 is a key of
		// its own, so it only extends a count already started.
		if (!pending.length && /^[0-9]$/.test(t) && (count || t !== "0") && !(t in keymap)) {
			count += t;
			swallow(e);
			changed();
			return;
		}

		const seq = [...pending, t].join(" ");
		if (seq in keymap) {
			swallow(e);
			const command = keymap[seq];
			const n = Math.max(1, parseInt(count, 10) || 1);
			reset();
			const held = settings.smoothScroll && HOLDABLE.has(command);
			if (held) holdKey = e.code;
			run(command, n, held);
		} else if (prefixes.has(seq)) {
			swallow(e);
			pending.push(t);
		} else if (pending.length || count) {
			// A sequence that went nowhere starts over from this key, as in
			// Vimium: after "g", "j" still scrolls.
			reset();
			onKeydown(e);
			return;
		} else if (!settings.passUnmappedKeys && t.length === 1) {
			swallow(e);
		}
		changed();
	}
	window.addEventListener("keydown", onKeydown, true);

	// ---- commands ---------------------------------------------------------------

	// ---- scrolling -------------------------------------------------------------
	//
	// What a scroll command moves, as Vimium picks it: the panel last clicked
	// in (nothing, if it only scrolls the other way); else the page, if it does; else the panel
	// under the middle of the screen; else the largest one on screen. Apps
	// that keep the page still and scroll a panel (Google Docs, Gmail, chat
	// apps) are why the last three exist. null when nothing in this frame
	// scrolls that way, and a subframe then hands the command to the top
	// frame: Google Docs' keys land in a hidden typing frame.

	const OVERFLOWS = new Set(["auto", "scroll", "overlay"]);
	let lastClicked = null;
	window.addEventListener("mousedown", (e) => { lastClicked = e.composedPath()[0]; }, true);

	function scrolls(el, axis) {
		const room = axis === "y" ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth;
		if (room < 2) return false;
		const style = getComputedStyle(el);
		return OVERFLOWS.has(axis === "y" ? style.overflowY : style.overflowX);
	}

	function pageScrolls(axis) {
		const root = document.scrollingElement || document.documentElement;
		if (!root) return false;
		const room = axis === "y" ? root.scrollHeight - window.innerHeight : root.scrollWidth - window.innerWidth;
		if (room < 2) return false;
		const hidden = (el) => el && getComputedStyle(el)[axis === "y" ? "overflowY" : "overflowX"] === "hidden";
		return !hidden(document.documentElement) && !(document.body && hidden(document.body) && root === document.body);
	}

	// axis undefined: either way.
	function scrollingAncestor(node, axis) {
		for (let el = node; el; el = el.parentElement || (el.getRootNode && el.getRootNode().host)) {
			if (el === document.body || el === document.documentElement) return null;
			if (el instanceof Element && (axis ? scrolls(el, axis) : scrolls(el, "y") || scrolls(el, "x"))) return el;
		}
		return null;
	}

	function largestScroller(axis) {
		let best = null;
		let bestArea = 0;
		for (const el of document.querySelectorAll("body *")) {
			const room = axis === "y" ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth;
			if (room < 2) continue;
			const r = el.getBoundingClientRect();
			const w = Math.min(r.right, window.innerWidth) - Math.max(r.left, 0);
			const h = Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0);
			if (w <= 0 || h <= 0 || w * h <= bestArea || !scrolls(el, axis)) continue;
			best = el;
			bestArea = w * h;
		}
		return best;
	}

	// Whether this frame is on screen in its parent. Google Docs types into a
	// frame parked off-screen, which can scroll but shows nothing. A
	// cross-origin frame's position is not readable, so it counts as shown.
	function frameShown() {
		try {
			const frame = window.frameElement;
			if (!frame) return true;
			const r = frame.getBoundingClientRect();
			const parent = window.parent;
			return r.width > 1 && r.height > 1 && r.bottom > 0 && r.right > 0
				&& r.top < parent.innerHeight && r.left < parent.innerWidth;
		} catch {
			return true;
		}
	}

	// window for the page, an element for a panel, STAY for a chosen panel
	// that does not scroll that way, or null.
	const STAY = {};
	function scrollTarget(axis) {
		if (!isTop && !frameShown()) return null;
		const clicked = lastClicked && lastClicked.isConnected && scrollingAncestor(lastClicked);
		if (clicked) return scrolls(clicked, axis) ? clicked : STAY;
		if (pageScrolls(axis)) return window;
		const middle = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
		return (middle && scrollingAncestor(middle, axis)) || largestScroller(axis);
	}

	// amount(viewport): how far, given the target's visible size.
	function scrollBy(axis, amount, held) {
		const target = scrollTarget(axis);
		if (target === STAY) return true;
		if (!target) return false;
		const size = target === window
			? (axis === "y" ? window.innerHeight : window.innerWidth)
			: (axis === "y" ? target.clientHeight : target.clientWidth);
		const d = amount(size);
		const glide = moveTo(target, axis, (from) => from + d);
		if (held && glide) hold = { glide, step: d, moved: 0 };
		return true;
	}

	function scrollToEdge(axis, end) {
		const target = scrollTarget(axis);
		if (target === STAY) return true;
		if (!target) return false;
		moveTo(target, axis, () => (end ? Infinity : 0));
		return true;
	}

	function position(target, axis) {
		if (target === window) return axis === "y" ? window.scrollY : window.scrollX;
		return axis === "y" ? target.scrollTop : target.scrollLeft;
	}

	function maxPosition(target, axis) {
		if (target === window) {
			const root = document.scrollingElement || document.documentElement;
			return axis === "y" ? root.scrollHeight - window.innerHeight : root.scrollWidth - window.innerWidth;
		}
		return axis === "y" ? target.scrollHeight - target.clientHeight : target.scrollWidth - target.clientWidth;
	}

	function setPosition(target, axis, pos) {
		target.scrollTo({ [axis === "y" ? "top" : "left"]: pos, behavior: "instant" });
	}

	// Smooth scrolling chases a goal: every frame covers the same share of
	// the distance left. A held key's repeats only push the goal further, so
	// it glides at a steady speed, where the browser's behavior: "smooth"
	// restarts its animation on every repeat and stutters. goal(from) gets
	// the goal of a glide already under way, so presses add up.
	const GLIDE_MS = 40;
	const glides = [];
	let glideFrame = 0;
	let glideTime = 0;

	function moveTo(target, axis, goal) {
		let glide = glides.find((g) => g.target === target && g.axis === axis);
		const to = Math.max(0, Math.min(goal(glide ? glide.goal : position(target, axis)), maxPosition(target, axis)));
		if (!settings.smoothScroll) {
			setPosition(target, axis, to);
			return;
		}
		if (!glide) {
			glide = { target, axis, pos: position(target, axis) };
			glides.push(glide);
		}
		glide.goal = to;
		if (!glideFrame) {
			glideTime = performance.now();
			glideFrame = requestAnimationFrame(glideStep);
		}
		return glide;
	}

	// A step or page scroll key moves for as long as it is held, as in
	// Vimium, instead of waiting out the system's key repeat delay: at
	// HOLD_STEPS steps a second from the moment it goes down, and never less
	// than the one step a press asks for. holdKey is the key, in the frame
	// that has it; hold is the glide it drives, in the frame that scrolls,
	// which for Google Docs is the top one.
	const HOLDABLE = new Set(["scrollDown", "scrollUp", "scrollLeft", "scrollRight",
		"scrollPageDown", "scrollPageUp", "scrollFullPageDown", "scrollFullPageUp"]);
	const HOLD_STEPS = 30;
	let holdKey = null;
	let hold = null;

	function releaseHold() {
		holdKey = null;
		hold = null;
		if (!isTop) window.top.postMessage({ [TAG]: { holdEnd: true } }, "*");
	}

	function clampPosition(target, axis, pos) {
		return Math.max(0, Math.min(pos, maxPosition(target, axis)));
	}

	function glideStep(now) {
		// A frame's timestamp can come before the press that asked for it.
		const elapsed = Math.min(Math.max(now - glideTime, 4), 100);
		const share = 1 - Math.exp(-elapsed / GLIDE_MS);
		glideTime = now;
		for (const glide of [...glides]) {
			const { target, axis } = glide;
			// Scrolled by something else (the mouse wheel, the page), or
			// gone: that takes over and the glide stops.
			const gone = target !== window && !target.isConnected;
			if (gone || Math.abs(position(target, axis) - glide.pos) > 2) {
				glides.splice(glides.indexOf(glide), 1);
				if (hold && hold.glide === glide) hold = null;
				continue;
			}
			const held = hold && hold.glide === glide;
			if (held) {
				const step = Math.abs(hold.step);
				const before = Math.max(step, hold.moved);
				hold.moved += (step * HOLD_STEPS * elapsed) / 1000;
				const grow = Math.max(step, hold.moved) - before;
				glide.goal = clampPosition(target, axis, glide.goal + Math.sign(hold.step) * grow);
			}
			const left = glide.goal - glide.pos;
			glide.pos = Math.abs(left) < 1 ? glide.goal : glide.pos + left * share;
			setPosition(target, axis, glide.pos);
			if (glide.pos === glide.goal && !held) glides.splice(glides.indexOf(glide), 1);
		}
		glideFrame = glides.length ? requestAnimationFrame(glideStep) : 0;
	}

	const step = () => settings.scrollStepSize;

	// Each returns false when nothing here scrolls that way (see above).
	const scrollCommands = {
		scrollDown: (n, held) => scrollBy("y", () => step() * n, held),
		scrollUp: (n, held) => scrollBy("y", () => -step() * n, held),
		scrollLeft: (n, held) => scrollBy("x", () => -step() * n, held),
		scrollRight: (n, held) => scrollBy("x", () => step() * n, held),
		scrollPageDown: (n, held) => scrollBy("y", (size) => (size / 2) * n, held),
		scrollPageUp: (n, held) => scrollBy("y", (size) => -(size / 2) * n, held),
		scrollFullPageDown: (n, held) => scrollBy("y", (size) => size * n, held),
		scrollFullPageUp: (n, held) => scrollBy("y", (size) => -size * n, held),
		scrollToTop: () => scrollToEdge("y", false),
		scrollToBottom: () => scrollToEdge("y", true),
		scrollToLeft: () => scrollToEdge("x", false),
		scrollToRight: () => scrollToEdge("x", true),
	};

	const pageCommands = {
		goBack: (n) => history.go(-n),
		goForward: (n) => history.go(n),
		goUp: (n) => {
			const url = new URL(location.href);
			const parts = url.pathname.split("/").filter(Boolean);
			url.pathname = "/" + parts.slice(0, Math.max(0, parts.length - n)).join("/");
			url.search = "";
			url.hash = "";
			location.href = url.href;
		},
		goToRoot: () => { location.href = location.origin + "/"; },
		reload: () => location.reload(),
		copyCurrentUrl: () => {
			navigator.clipboard.writeText(location.href).then(
				() => flash(`Yanked ${location.href}`),
				() => flash("Could not copy the URL"),
			);
		},
		enterInsertMode: () => { insertMode = true; },
		enterCommandMode: () => openCommandLine(),
		showHelp: () => toggleHelp(),
		toggleStatusBar: () => { barToggledOff = !barToggledOff; },
		enterFindMode: () => openFind(),
		importConfig: () => importConfig(),
		open: () => openPrompt("command", "open "),
		openInNewTab: () => openPrompt("command", "open -t "),
		switchToTab: () => openPrompt("command", "switchToTab "),
		savePage: () => savePage(),
		// The address bar's Ctrl+L: the URL is there to edit, and selected,
		// so typing straight away replaces it.
		editUrl: () => {
			openPrompt("command", `open ${location.href}`);
			bar().input.setSelectionRange("open ".length, bar().input.value.length);
		},
		exportConfig: () => exportConfig(),
		importDefaults: () => {
			chrome.runtime.sendMessage({ importDefaults: true })
				.catch(() => false)
				.then((ok) => flash(ok ? "Loaded the default keymap" : "Could not load the default keymap"));
		},
		performFind: (n) => findNext(n, 1),
		performBackwardsFind: (n) => findNext(n, -1),
		focusInput: (n) => {
			const visible = (el) => {
				const r = el.getBoundingClientRect();
				return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
			};
			const inputs = [...document.querySelectorAll("input, textarea, [contenteditable]")]
				.filter((el) => editable(el) && visible(el));
			const el = inputs[Math.min(n, inputs.length) - 1];
			if (!el) return;
			gotInputs = inputs;
			el.focus();
			caretToEnd(el);
		},
	};

	function caretToEnd(el) {
		if (el.isContentEditable) {
			const range = document.createRange();
			range.selectNodeContents(el);
			range.collapse(false);
			const selection = window.getSelection();
			selection.removeAllRanges();
			selection.addRange(range);
			return;
		}
		// Inputs like email and number have no selection and throw.
		try {
			el.setSelectionRange(el.value.length, el.value.length);
		} catch {}
	}

	// Vimium's focusInput: after gi, Tab and Shift+Tab step through the same
	// fields, wrapping at the ends, until focus goes anywhere else.
	let gotInputs = [];
	function cycleInputs(e) {
		if (!gotInputs.length) return false;
		const at = gotInputs.indexOf(deepActive());
		if (at === -1) {
			gotInputs = [];
			return false;
		}
		if (e.key !== "Tab" || e.ctrlKey || e.altKey || e.metaKey) return false;
		swallow(e);
		const n = gotInputs.length;
		gotInputs[(at + (e.shiftKey ? -1 : 1) + n) % n].focus();
		return true;
	}

	// held: started by a key that is still down, for a scroll to keep going.
	function run(command, n, held = false) {
		const where = VIMODE_COMMANDS[command] && VIMODE_COMMANDS[command].where;
		if (where === "tab") {
			chrome.runtime.sendMessage({ tabCommand: command, count: n }).catch(() => {});
		} else if (where === "hints") {
			chrome.runtime.sendMessage({ hintsStart: command }).catch(() => {});
		} else if (TOP_ONLY.has(command) && !isTop) {
			window.top.postMessage({ [TAG]: { topCommand: command, count: n } }, "*");
		} else if (Object.hasOwn(scrollCommands, command)) {
			if (!scrollCommands[command](n, held) && !isTop) {
				window.top.postMessage({ [TAG]: { topCommand: command, count: n, held } }, "*");
			}
		} else if (pageCommands[command]) {
			pageCommands[command](n);
		}
		changed();
	}

	// Drawn by the top frame (the command line, the help screen) or kept there
	// (the search, which covers the top document only), so a subframe hands
	// them up.
	const TOP_ONLY = new Set(["enterCommandMode", "showHelp", "toggleStatusBar", "importConfig", "exportConfig", "open", "openInNewTab", "editUrl", "switchToTab", "savePage", "enterFindMode", "performFind", "performBackwardsFind"]);

	// ---- link hints ---------------------------------------------------------------
	//
	// Vimium's, frame by frame. The background worker (see "link hints" there)
	// asks every frame to collect what it would hint, deals out the hint
	// strings, and relays the typed keys; each frame draws its own labels,
	// narrows them, and activates its element when the match is one of its
	// own. Keys are sent from whichever frame has focus.

	let hintMode = false;
	let hintKind = "";
	let candidates = [];
	let markers = [];
	let hintHost = null;
	let hintLayer = null;
	let hintStyle = null;

	// What Vimium hints: links, form controls, and anything a page has marked
	// as clickable by role, handler, tabindex or Google's jsaction.
	const CLICKABLE = [
		"a[href]", "area[href]", "button", "input:not([type=hidden])", "select", "textarea",
		"summary", "label[for]", "[onclick]", "[contenteditable]:not([contenteditable=false])",
		"[role=button]", "[role=link]", "[role=checkbox]", "[role=radio]", "[role=tab]",
		"[role=menuitem]", "[role=menuitemcheckbox]", "[role=menuitemradio]", "[role=option]",
		"[role=switch]", "[role=treeitem]", "[role=combobox]", "[tabindex]:not([tabindex='-1'])",
		"[jsaction*='click']", "video[controls]", "audio[controls]",
	].join(",");

	// Vimium's default hint look: yellow gradient labels, dark bold capitals,
	// typed characters faded. The user's style.css is appended after it, so
	// any rule here can be overridden from the dotfiles. Matched characters
	// carry .matched; each label is a .vimode-hint of one span per character.
	// Vimode's hosts are custom elements that are never defined (a content
	// script cannot define them), and pages may hide those until they are:
	// Reddit hides them with visibility. A page's rules beat a shadow root's
	// :host ones, unless :host is !important.
	const HOST_CSS = ":host { all: initial !important; }";

	const HINT_CSS = `
		${HOST_CSS}
		.layer { position: fixed; inset: 0; z-index: 2147483647; pointer-events: none; }
		.vimode-hint {
			position: fixed; display: block; white-space: nowrap; overflow: hidden;
			padding: 1px 3px 0 3px; border: solid 1px #c38a22; border-radius: 3px;
			background: linear-gradient(to bottom, #fff785 0%, #ffc542 100%);
			box-shadow: 0 3px 7px 0 rgba(0, 0, 0, 0.3);
			font: bold 11px Helvetica, Arial, sans-serif; line-height: normal;
			color: #302505; text-shadow: 0 1px 0 rgba(255, 255, 255, 0.6);
		}
		.vimode-hint .matched { color: #d4ac3a; }
		.vimode-scrollable {
			position: fixed; box-sizing: border-box;
			border: 2px solid #ffc542; border-radius: 3px;
		}
	`;

	// Every root to search: the document and each open shadow root in it.
	function roots(root, out = []) {
		out.push(root);
		for (const el of root.querySelectorAll("*")) if (el.shadowRoot) roots(el.shadowRoot, out);
		return out;
	}

	// A frame scrolled out of its parent, or hidden offscreen as Google Docs
	// does with its typing frame, hints nothing. A cross-origin frame cannot
	// see its own frame element, so it is taken as visible.
	function frameVisible() {
		if (document.hidden || !innerWidth || !innerHeight) return false;
		try {
			const fe = window.frameElement;
			if (fe) {
				const r = fe.getBoundingClientRect();
				const pw = fe.ownerDocument.defaultView;
				if (r.width < 3 || r.height < 3 || r.bottom <= 0 || r.right <= 0
					|| r.top >= pw.innerHeight || r.left >= pw.innerWidth) return false;
			}
		} catch {}
		return true;
	}

	function clip(r) {
		const box = {
			left: Math.max(0, r.left), top: Math.max(0, r.top),
			right: Math.min(innerWidth, r.right), bottom: Math.min(innerHeight, r.bottom),
		};
		return box.right - box.left >= 3 && box.bottom - box.top >= 3 ? box : null;
	}

	// The first on-screen box of an element. A link wrapping block content
	// (an image, a card) often has no box of its own, so its children's count.
	function visibleRect(el) {
		for (const r of el.getClientRects()) {
			const box = clip(r);
			if (box) return box;
		}
		for (const child of el.children) {
			for (const r of child.getClientRects()) {
				const box = clip(r);
				if (box) return box;
			}
		}
		return null;
	}

	// Covered by something else (a modal, a sticky header) means not hinted.
	function unobscured(el, rect, root) {
		const points = [
			[(rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2],
			[rect.left + 2, rect.top + 2],
		];
		for (const [x, y] of points) {
			const hit = (root.elementFromPoint ? root : document).elementFromPoint(x, y);
			if (hit && (hit === el || el.contains(hit) || hit.contains(el))) return true;
		}
		return false;
	}

	// The page, if it scrolls, then every panel that does.
	function collectScrollable() {
		const found = [];
		const page = document.scrollingElement || document.documentElement;
		if (page && (pageScrolls("y") || pageScrolls("x"))) {
			const rect = clip({ left: 0, top: 0, right: innerWidth, bottom: innerHeight });
			if (rect) found.push({ el: page, rect });
		}
		for (const root of roots(document)) {
			for (const el of root.querySelectorAll("*")) {
				if (el === page || editable(el) || !(scrolls(el, "y") || scrolls(el, "x"))) continue;
				if (getComputedStyle(el).visibility !== "visible") continue;
				const rect = visibleRect(el);
				if (rect && unobscured(el, rect, root)) found.push({ el, rect });
			}
		}
		return found;
	}

	function collect(mode) {
		candidates = [];
		if (!frameVisible()) return 0;
		if (mode === "scroll") {
			candidates = collectScrollable();
			return candidates.length;
		}
		const found = [];
		for (const root of roots(document)) {
			for (const el of root.querySelectorAll(CLICKABLE)) {
				if (el.disabled || getComputedStyle(el).visibility !== "visible") continue;
				const rect = visibleRect(el);
				if (rect && unobscured(el, rect, root)) found.push({ el, rect });
			}
		}
		// A clickable inside another with the same box is one target, as
		// Vimium treats it: keep the outer one.
		const byEl = new Map(found.map((c) => [c.el, c]));
		const same = (a, b) => ["left", "top", "right", "bottom"].every((k) => Math.abs(a[k] - b[k]) < 2);
		candidates = found.filter(({ el, rect }) => {
			for (let p = el.parentElement; p; p = p.parentElement) {
				const outer = byEl.get(p);
				if (outer && same(outer.rect, rect)) return false;
			}
			return true;
		});
		return candidates.length;
	}

	function layer() {
		if (hintHost) return hintLayer;
		hintHost = document.createElement("vimode-hints");
		const root = hintHost.attachShadow({ mode: "closed" });
		hintStyle = document.createElement("style");
		hintStyle.textContent = HINT_CSS + userCss;
		hintLayer = document.createElement("div");
		hintLayer.className = "layer";
		root.append(hintStyle, hintLayer);
		(document.documentElement || document).append(hintHost);
		// Dark Reader's filter mode inverts the page, labels included.
		const html = document.documentElement;
		if (html && html.getAttribute("data-darkreader-mode") === "filter") {
			hintLayer.style.filter = "invert(100%) hue-rotate(180deg)";
		}
		return hintLayer;
	}

	function removeLayer() {
		if (hintHost) hintHost.remove();
		hintHost = hintLayer = hintStyle = null;
		markers = [];
	}

	function showHints(hints, mode) {
		removeLayer();
		hintMode = true;
		hintKind = mode;
		reset();
		if (hints.length) {
			const l = layer();
			markers = hints.map((hint, i) => {
				const { el, rect } = candidates[i];
				let outline = null;
				if (mode === "scroll") {
					outline = document.createElement("div");
					outline.className = "vimode-scrollable";
					Object.assign(outline.style, {
						left: `${rect.left}px`, top: `${rect.top}px`,
						width: `${rect.right - rect.left}px`, height: `${rect.bottom - rect.top}px`,
					});
					l.prepend(outline);
				}
				const node = document.createElement("div");
				node.className = "vimode-hint";
				node.style.left = `${rect.left}px`;
				node.style.top = `${rect.top}px`;
				for (const ch of hint.toUpperCase()) {
					const span = document.createElement("span");
					span.textContent = ch;
					node.append(span);
				}
				l.append(node);
				return { el, node, outline, hint };
			});
		}
		changed();
	}

	function filterHints(typed) {
		for (const m of markers) {
			const on = m.hint.startsWith(typed);
			m.node.style.display = on ? "" : "none";
			if (m.outline) m.outline.style.display = on ? "" : "none";
			[...m.node.children].forEach((span, i) => span.classList.toggle("matched", on && i < typed.length));
		}
	}

	// Space, as in Vimium: labels that overlap change which is on top.
	function rotateHints() {
		if (hintLayer) hintLayer.append(...[...hintLayer.querySelectorAll(".vimode-hint")].reverse());
	}

	function exitHints() {
		hintMode = false;
		candidates = [];
		removeLayer();
		changed();
	}

	function hintKeydown(e) {
		swallow(e);
		if (e.repeat && e.key === "Shift") return;
		const key = e.key === "Shift" ? "ShiftDown"
			: e.key === " " ? "Space"
			: ["Escape", "Backspace"].includes(e.key) ? e.key
			: e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey ? e.key
			: null;
		if (key) chrome.runtime.sendMessage({ hintsKey: key }).catch(() => {});
	}
	window.addEventListener("keyup", (e) => {
		if (hintMode && e.key === "Shift") {
			swallow(e);
			chrome.runtime.sendMessage({ hintsKey: "ShiftUp" }).catch(() => {});
		}
	}, true);
	// A click anywhere ends hint mode, as Escape would.
	window.addEventListener("mousedown", () => {
		if (hintMode) chrome.runtime.sendMessage({ hintsKey: "Escape" }).catch(() => {});
	}, true);

	// Vimium's DomUtils.simulateClick: the whole pointer sequence, so handlers
	// listening for mousedown or pointerup fire as well as onclick ones.
	function simulateClick(el, mods = {}) {
		for (const type of ["pointerover", "mouseover", "pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
			const Event = type.startsWith("pointer") ? PointerEvent : MouseEvent;
			el.dispatchEvent(new Event(type, {
				bubbles: true, cancelable: true, composed: true, view: window, button: 0, ...mods,
			}));
		}
	}

	// A brief outline around what was picked, as Vimium shows.
	function flashElement(el) {
		const r = visibleRect(el);
		if (!r) return;
		const host = document.createElement("vimode-hints");
		const box = document.createElement("div");
		Object.assign(box.style, {
			position: "fixed", left: `${r.left}px`, top: `${r.top}px`,
			width: `${r.right - r.left}px`, height: `${r.bottom - r.top}px`,
			border: "2px solid #ff8040", borderRadius: "3px", boxSizing: "border-box",
			zIndex: "2147483647", pointerEvents: "none",
		});
		const style = document.createElement("style");
		style.textContent = HOST_CSS;
		host.attachShadow({ mode: "closed" }).append(style, box);
		(document.documentElement || document).append(host);
		setTimeout(() => host.remove(), 400);
	}

	function activateHint(index, mode) {
		const m = markers[index];
		if (!m) return;
		const el = m.el;
		markActed();
		flashElement(el);
		const link = el.closest("a[href], area[href]");
		const url = link && link.href && !/^javascript:/i.test(link.href) ? link.href : null;
		if (mode === "scroll") {
			// Scroll commands follow the last click, and the page's own element leads them back to the page.
			lastClicked = el;
			const active = deepActive();
			if (editable(active)) active.blur();
			window.focus();
		} else if (mode === "copy") {
			if (!url) return flash("No link to copy");
			navigator.clipboard.writeText(url).then(() => flash(`Yanked ${url}`), () => flash("Could not copy the link"));
		} else if (mode === "newTab" || mode === "newForegroundTab" || mode === "queue") {
			if (url) chrome.runtime.sendMessage({ openUrl: url, active: mode === "newForegroundTab" }).catch(() => {});
			else simulateClick(el, { ctrlKey: true, shiftKey: mode === "newForegroundTab" });
		} else if (mode === "download") {
			simulateClick(el, { altKey: true });
		} else if (editable(el) || el.tagName === "SELECT") {
			el.focus();
		} else {
			simulateClick(el);
			if (el.matches("button, input, [tabindex]")) el.focus({ preventScroll: true });
		}
	}

	chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
		const h = msg && msg.vimodeHints;
		if (!h) return;
		if (h.op === "collect") return sendResponse({ count: collect(h.mode) });
		if (h.op === "show") showHints(h.hints, h.mode);
		else if (h.op === "filter") filterHints(h.typed);
		else if (h.op === "rotate") rotateHints();
		else if (h.op === "activate") activateHint(h.index, h.mode);
		else if (h.op === "exit") exitHints();
		else if (h.op === "flash") flash(h.text);
		sendResponse({});
	});

	// ---- reporting, and the bar ---------------------------------------------------

	// A focused field counts only while this frame has focus; `i` counts for
	// the tab wherever focus has gone since (see tabInsert).
	const frameState = () => ({
		insert: insertMode || (document.hasFocus() && insertNow()),
		keys: count + pending.join(""),
		pending: [...pending],
	});

	let flashText = "";
	let flashTimer = null;
	function flash(text) {
		if (!isTop) {
			window.top.postMessage({ [TAG]: { flash: text } }, "*");
			return;
		}
		flashText = text;
		clearTimeout(flashTimer);
		flashTimer = setTimeout(() => { flashText = ""; render(); }, 2000);
		render();
	}

	// focusout fires before focus lands on the next element, so the check
	// waits a tick rather than flashing "normal" between fields.
	const changed = () => setTimeout(isTop ? render : report, 0);
	const report = () => window.top.postMessage({ [TAG]: frameState() }, "*");

	for (const ev of ["focusin", "focusout", "focus", "blur"]) {
		window.addEventListener(ev, changed, true);
	}
	document.addEventListener("visibilitychange", changed);
	document.addEventListener("fullscreenchange", changed);
	// A backstop for focus changes no event announces (an element removed
	// while focused, a tab switch), and what keeps the URL current on pages
	// that change it with pushState. Only a page on screen does any work.
	setInterval(() => { if (!document.hidden) changed(); }, 250);

	// Replaced in the top frame, the only one with a command line and a help
	// screen.
	let commandKey = () => false;
	let helpKey = () => false;
	let findEscape = () => false;

	if (!isTop) return;

	// Top frame: its own state plus every subframe's last report, keyed by the
	// frame's window so a frame that reports twice replaces its old one.
	const frames = new Map();
	toFrames = (msg) => {
		for (const win of frames.keys()) win.postMessage({ [TAG]: msg }, "*");
	};
	window.addEventListener("message", (e) => {
		const msg = e.data && typeof e.data === "object" ? e.data[TAG] : undefined;
		if (!msg || typeof msg !== "object") return;
		if (typeof msg.flash === "string") flash(msg.flash);
		else if (msg.leaveInsert || msg.acted) toTab(msg);
		else if (msg.holdEnd) hold = null;
		else if (TOP_ONLY.has(msg.topCommand) || Object.hasOwn(scrollCommands, msg.topCommand)) run(msg.topCommand, Math.max(1, Number(msg.count) || 1), msg.held === true);
		else frames.set(e.source, msg);
		changed();
	});

	// The link under the pointer, if any. Only this frame's links: one inside
	// an iframe is not seen, which qutebrowser does not manage either.
	let hovered = null;
	document.addEventListener("mouseover", (e) => {
		const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
		const next = a ? a.href : null;
		if (next !== hovered) {
			hovered = next;
			changed();
		}
	}, true);

	// qutebrowser's {url:pretty}: percent-escapes decoded so the address reads
	// as text, left encoded where decoding would fail.
	function pretty(href) {
		try {
			return decodeURI(href);
		} catch {
			return href;
		}
	}

	// A full-width strip along the bottom, in qutebrowser's statusbar colours
	// from its config.py: plain grey in normal mode, GREEN with "-- INSERT --"
	// on ON_ACCENT in insert mode. The right side holds pending keys and the
	// URL: FG for http, GREEN for https, BLUE for a hovered link, which
	// replaces the page's URL while the pointer is on it. In insert mode a
	// GREEN https URL would vanish into the bar, so there it takes the label's
	// colour; a hovered link stays BLUE. It overlays the page rather than
	// shrinking it (an extension cannot resize the viewport), and clicks pass
	// through it.
	let host = null;
	let barToggledOff = false;
	function bar() {
		if (host) return host;
		host = document.createElement("vimode-bar");
		const root = host.attachShadow({ mode: "closed" });
		root.innerHTML = `<style>
			${HOST_CSS}
			.bar {
				position: fixed; left: 0; right: 0; bottom: 0; z-index: 2147483647;
				box-sizing: border-box; height: 20px; padding: 0 8px;
				display: flex; gap: 16px;
				background: #3a3a3a; color: #dddddd;
				font: 600 11px/20px "JetBrainsMono Nerd Font", "JetBrains Mono", monospace;
				pointer-events: none;
			}
			span { white-space: nowrap; }
			.mode, .keys { flex: none; }
			.url { flex: 1; min-width: 0; text-align: right; overflow: hidden; text-overflow: ellipsis; }
			.url.https { color: #a6e3a1; }
			.url.hover { color: #89b4fa; }
			.bar.hidden, .bar.hidden * { opacity: 0; pointer-events: none; }
			.bar.insert { background: #a6e3a1; color: #1e1b22; }
			.bar.insert .url:not(.hover) { color: #1e1b22; }
			.cmd { display: none; flex: 1; min-width: 0; }
			.cmd input {
				all: unset; flex: 1; min-width: 0; color: #dddddd; caret-color: #dddddd;
				font: inherit; pointer-events: auto;
			}
			.cmd .count { flex: none; padding-left: 16px; }
			.cmd .count.none { color: #f38ba8; }
			.bar.command { background: #2c292f; }
			.bar.command .cmd { display: flex; }
			.bar.command .mode, .bar.command .url, .bar.command .keys { display: none; }
			.shield { position: fixed; inset: 0; z-index: 2147483647; display: none; pointer-events: auto; }
			.shield.open { display: block; }
			.completion {
				position: fixed; left: 0; right: 0; bottom: 20px; z-index: 2147483647;
				max-height: 40vh; overflow-y: auto; display: none;
				background: #2c292f; color: #dddddd;
				font: 11px/18px "JetBrainsMono Nerd Font", "JetBrains Mono", monospace;
				pointer-events: none;
			}
			.completion.open { display: block; }
			.keyhint {
				position: fixed; left: 0; bottom: 20px; z-index: 2147483647;
				display: none; padding: 4px 10px; border-top-right-radius: 6px;
				background: #2c292fee; color: #dddddd;
				font: 11px/17px "JetBrainsMono Nerd Font", "JetBrains Mono", monospace;
				pointer-events: none;
			}
			.keyhint.open { display: grid; grid-template-columns: auto auto; column-gap: 24px; }
			.keyhint .typed { color: #8a8590; }
			.help {
				position: fixed; inset: 0; z-index: 2147483647; display: none;
				align-items: center; justify-content: center;
				background: rgba(0, 0, 0, 0.45); pointer-events: auto;
			}
			.help.open { display: flex; }
			.help .panel {
				width: min(920px, calc(100vw - 48px)); max-height: calc(100vh - 96px);
				overflow-y: auto; overflow-x: hidden;
				box-sizing: border-box; padding: 18px 24px; border-radius: 10px;
				background: #2c292f; color: #dddddd; box-shadow: 0 12px 40px rgba(0, 0, 0, 0.5);
				font: 12px/20px "JetBrainsMono Nerd Font", "JetBrains Mono", monospace;
			}
			.help h1 { margin: 0 0 12px; font-size: 15px; color: #cba6f7; }
			.help .groups { columns: 2 380px; column-gap: 32px; }
			.help section { break-inside: avoid; margin-bottom: 16px; }
			.help h2 {
				margin: 0 0 4px; padding-bottom: 2px; font-size: 12px; color: #cba6f7;
				border-bottom: 1px solid #4a4452;
			}
			.help .row { display: grid; grid-template-columns: 11ch minmax(0, 1fr); column-gap: 12px; }
			.help .row span:last-child { white-space: normal; }
			.help .keys { color: #a6e3a1; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
			.help .hint { margin-top: 4px; color: #8a8590; }
			.keyhint .rest { color: #cba6f7; font-weight: 600; }
			.completion .category {
				padding: 0 8px; background: #231f26; color: #cba6f7; font-weight: 600;
				border-top: 1px solid #231f26; border-bottom: 1px solid #231f26;
			}
			.completion .row { display: flex; gap: 16px; padding: 0 8px; white-space: nowrap; }
			.completion .row.selected { background: #3d3744; color: #ffffff; }
			.completion .name { flex: none; width: 22ch; overflow: hidden; text-overflow: ellipsis; }
			.completion .desc { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
			.completion .bind { flex: none; color: #8a8590; }
			.completion.urls .name { flex: 1 1 0; width: auto; }
			.completion.urls .desc { flex: 1 1 0; color: #b0aab8; }
			.completion.urls .row.selected .desc { color: #ffffff; }
			.completion .match { color: #cba6f7; }
		</style>
		<div class="shield"></div>
		<div class="completion"></div>
		<div class="keyhint"></div>
		<div class="help"><div class="panel"></div></div>
		<div class="bar"><span class="cmd"><span class="prefix">:</span><input spellcheck="false" autocomplete="off"><span class="count"></span></span><span class="mode"></span><span class="url"></span><span class="keys"></span></div>`;
		host.box = root.querySelector(".bar");
		host.shield = root.querySelector(".shield");
		host.completion = root.querySelector(".completion");
		host.keyhint = root.querySelector(".keyhint");
		host.help = root.querySelector(".help");
		host.help.addEventListener("mousedown", (e) => {
			if (e.target === host.help) closeHelp();
		});
		host.input = root.querySelector(".cmd input");
		host.mode = root.querySelector(".mode");
		host.url = root.querySelector(".url");
		host.keys = root.querySelector(".keys");
		host.promptPrefix = root.querySelector(".cmd .prefix");
		host.count = root.querySelector(".cmd .count");
		host.input.addEventListener("input", (e) => {
			typed = host.input.value;
			// Deleting never brings an inline completion back, as in the
			// browser's own address bar: Backspace would just re-add it.
			deleting = !!(e.inputType && e.inputType.startsWith("delete"));
			if (promptKind === "find") {
				findType(typed);
				return;
			}
			selected = -1;
			renderCompletion();
		});
		// Clicking away from a search keeps it, as Enter does.
		host.input.addEventListener("blur", () => {
			// The window lost focus: the browser gives it back to the input on return.
			if (!document.hasFocus()) return;
			// Clicked away: focus went where the click put it, so it is not
			// given back.
			if (commandOpen) returnFocus = null;
			if (promptKind === "find") acceptFind();
			else closeCommandLine();
		});
		return host;
	}

	const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };

	function render() {
		const own = frameState();
		let insert = own.insert;
		let keys = own.keys;
		let pendingTokens = own.pending;
		for (const [win, state] of frames) {
			if (win.closed) {
				frames.delete(win);
				continue;
			}
			if (state.insert) insert = true;
			if (state.keys) keys = state.keys;
			if (state.pending && state.pending.length) pendingTokens = state.pending;
		}
		if (insert !== tabInsert) {
			tabInsert = insert;
			toFrames({ tabInsert });
		}
		const b = bar();
		const html = document.documentElement;
		if (!b.isConnected && html) html.append(b);
		// Every frame is sent the hints, so the top frame's own hintMode covers
		// the tab. Hints take keys even from a focused field, so they win.
		b.box.classList.toggle("insert", insert && !hintMode && !commandOpen);
		b.box.classList.toggle("command", commandOpen);
		// Takes the pointer off whatever link it rests on, so the browser drops its URL preview over the prompt.
		b.shield.classList.toggle("open", commandOpen);
		const mode = commandOpen ? (promptKind === "find" ? "search" : "command")
			: hintMode ? "hints" : insert ? "insert" : "normal";
		// Hidden by opacity, not display, so a hidden prompt still takes focus and keys.
		b.box.classList.toggle("hidden", !settings.statusBar.includes(mode) || (barToggledOff && !commandOpen));
		setText(b.mode, hintMode ? (hintKind === "scroll" ? "-- SCROLL --" : "-- HINT --") : insert ? "-- INSERT --" : "");
		setText(b.keys, keys || findStatus());
		setText(b.count, promptKind === "find" ? findStatus() || (typed ? "[0/0]" : "") : "");
		b.count.classList.toggle("none", promptKind === "find" && !!typed && !findMatches.length);
		keyhint(b, commandOpen ? [] : pendingTokens);
		setText(b.url, flashText || pretty(hovered || location.href));
		b.url.classList.toggle("hover", !flashText && hovered !== null);
		b.url.classList.toggle("https", !flashText && location.protocol === "https:");
		// Out of the way of fullscreen video and presentations.
		b.box.style.display = document.fullscreenElement && !commandOpen ? "none" : "flex";
		// Dark Reader's filter mode (its choice on Google Docs) inverts the
		// whole page with a CSS filter on <html>, bar included. Inverting it
		// back keeps the colours right.
		const inverted = html && html.getAttribute("data-darkreader-mode") === "filter";
		b.box.style.filter = inverted ? "invert(100%) hue-rotate(180deg)" : "";
		b.completion.style.filter = b.box.style.filter;
	}

	// ---- the help screen -----------------------------------------------------------
	//
	// Vimium's `?`: every mapped key, grouped under the headings commands.js
	// gives them, with each command's description. Escape or showHelp's key
	// closes it, as does a click outside the panel; j and k scroll it. It is
	// built from the current keymap each time it opens, so it never lags
	// behind an import.

	let helpOpen = false;

	function toggleHelp() {
		if (helpOpen) closeHelp();
		else openHelp();
	}

	function openHelp() {
		const b = bar();
		const byCommand = bindings();
		const groups = new Map(["Modes", "Scrolling", "Navigation", "Find", "Tabs", "Link hints", "Vimode"].map((g) => [g, []]));
		for (const [name, { desc, group }] of Object.entries(VIMODE_COMMANDS)) {
			if (!byCommand[name]) continue;
			if (!groups.has(group)) groups.set(group, []);
			groups.get(group).push([byCommand[name].join(" "), desc]);
		}
		showPanel("Vimode", groups, "Escape closes this. j and k scroll it, Ctrl-D and Ctrl-U by half a page.");
	}

	// The help screen's overlay, also used to list what an import skipped:
	// a title, then sections of [left, right] rows in two columns.
	function showPanel(heading, groups, footer) {
		const b = bar();
		const panel = b.help.querySelector(".panel");
		panel.replaceChildren();
		const title = document.createElement("h1");
		title.textContent = heading;
		const columns = document.createElement("div");
		columns.className = "groups";
		for (const [group, rows] of groups) {
			if (!rows.length) continue;
			const section = document.createElement("section");
			const h = document.createElement("h2");
			h.textContent = group;
			section.append(h);
			for (const [keys, desc] of rows) {
				const row = document.createElement("div");
				row.className = "row";
				const k = document.createElement("span");
				k.className = "keys";
				k.textContent = keys;
				k.title = keys;
				const d = document.createElement("span");
				d.textContent = desc;
				row.append(k, d);
				section.append(row);
			}
			columns.append(section);
		}
		const foot = document.createElement("div");
		foot.className = "hint";
		foot.textContent = footer;
		panel.append(title, columns, foot);
		panel.scrollTop = 0;
		b.help.style.filter = b.box.style.filter;
		b.help.classList.add("open");
		helpOpen = true;
		// Keys for the help screen are read here, in the top frame, so focus
		// comes out of any iframe it was in (Google Docs' editor, say).
		leaveFrame();
	}

	// ---- importing the config -------------------------------------------------
	//
	// A file picker, since an extension cannot read files on disk by path. A
	// file ending in .css is taken as the styles, anything else as the keymap,
	// and a file not picked keeps what was imported before; the raw texts are
	// kept in storage for that. Every tab picks the new config up from
	// storage. A picker needs a user gesture, which the key that ran the
	// command is (an iframe's gesture counts for the top frame too).

	// A config file's text, or { error } for one that cannot be: too big, or
	// not text (a zip, an image) by its NUL bytes or invalid UTF-8.
	const CONFIG_MAX_BYTES = 256 * 1024;
	async function readConfigFile(file) {
		if (file.size > CONFIG_MAX_BYTES) return { error: "is too big for a config" };
		const bytes = new Uint8Array(await file.arrayBuffer());
		if (bytes.includes(0)) return { error: "is not a text file" };
		try {
			return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} catch {
			return { error: "is not a text file" };
		}
	}

	function importConfig() {
		const input = document.createElement("input");
		input.type = "file";
		input.multiple = true;
		input.addEventListener("change", async () => {
			const { source = {} } = await chrome.storage.local.get("source");
			const names = [];
			let keymapPicked = false;
			for (const file of input.files) {
				const text = await readConfigFile(file);
				if (typeof text !== "string") {
					flash(`Not imported: ${file.name} ${text.error}; the current config is kept`);
					return;
				}
				if (file.name.toLowerCase().endsWith(".css")) source.css = { name: file.name, text };
				else {
					source.keymap = { name: file.name, text };
					keymapPicked = true;
				}
				names.push(file.name);
			}
			if (!names.length) return;
			// A keymap that maps nothing is almost surely the wrong file, and
			// would leave every key dead.
			if (keymapPicked && !Object.keys(vimodeParse(source.keymap.text).keymap).length) {
				flash(`Not imported: ${source.keymap.name} maps no keys; the current config is kept`);
				return;
			}
			const parsed = await vimodeSaveConfig(source);
			const skipped = parsed.errors.length;
			flash(`Imported ${names.join(", ")}${skipped ? `, skipped ${skipped} line${skipped > 1 ? "s" : ""}` : ""}`);
			if (skipped) {
				showPanel("Import", new Map([[source.keymap.name, parsed.errors]]), "These lines were skipped; the rest loaded. Escape closes this.");
			}
		});
		input.click();
	}

	// The stored files as downloads, keymap as vimoderc: a starting point for
	// your own config, the defaults included. A download link rather than the
	// downloads API, which would be one more permission. A text/plain blob
	// would be saved as vimoderc.txt.
	async function exportConfig() {
		const { source = {} } = await chrome.storage.local.get("source");
		const files = [];
		if (source.keymap) files.push(["vimoderc", source.keymap.text]);
		if (source.css) files.push(["style.css", source.css.text]);
		if (!files.length) {
			flash("Nothing to export; :importDefaults loads the defaults");
			return;
		}
		for (const [name, text] of files) {
			const a = document.createElement("a");
			a.href = URL.createObjectURL(new Blob([text], { type: "application/octet-stream" }));
			a.download = name;
			a.click();
			setTimeout(() => URL.revokeObjectURL(a.href), 1000);
		}
		flash(`Exported ${files.map(([name]) => name).join(", ")}`);
	}

	async function savePage() {
		flash("Saving the page");
		const page = await chrome.runtime.sendMessage({ savePage: true }).catch(() => null);
		if (!page) {
			flash("Could not save the page");
			return;
		}
		const bytes = Uint8Array.from(atob(page.data), (c) => c.charCodeAt(0));
		const a = document.createElement("a");
		a.href = URL.createObjectURL(new Blob([bytes], { type: "multipart/related" }));
		a.download = page.name;
		a.click();
		setTimeout(() => URL.revokeObjectURL(a.href), 1000);
		flash(`Saved ${page.name}`);
	}

	function closeHelp() {
		helpOpen = false;
		bar().help.classList.remove("open");
	}

	helpKey = (e) => {
		if (!helpOpen) return false;
		const t = token(e);
		if (!t) return true;
		swallow(e);
		const panel = bar().help.querySelector(".panel");
		const showHelpKeys = Object.entries(keymap).filter(([, c]) => c === "showHelp").map(([k]) => k);
		if (t === "<esc>" || showHelpKeys.includes(t)) {
			// See returnFocus.
			closingKeys.add(e.code);
			closeHelp();
		}
		else if (t === "j" || t === "<down>") panel.scrollBy(0, 60);
		else if (t === "k" || t === "<up>") panel.scrollBy(0, -60);
		else if (t === "<c-d>") panel.scrollBy(0, panel.clientHeight / 2);
		else if (t === "<c-u>") panel.scrollBy(0, -panel.clientHeight / 2);
		return true;
	};

	// ---- the key hint -------------------------------------------------------------
	//
	// qutebrowser's keyhint: once a key sequence is half typed ("b", "gb"), a
	// panel above the bar lists every mapping that continues it, the typed
	// part dimmed, the rest highlighted, and each one's command. It waits
	// keyhintDelay ms (qutebrowser's 500 by default) so that a sequence typed
	// without hesitating never flashes it; a negative delay turns it off.

	let keyhintFor = "";
	let keyhintShown = false;
	let keyhintTimer = null;

	function keyhint(b, tokens) {
		const key = tokens.join(" ");
		if (key !== keyhintFor) {
			keyhintFor = key;
			keyhintShown = false;
			clearTimeout(keyhintTimer);
			if (key && settings.keyhintDelay >= 0) {
				keyhintTimer = setTimeout(() => {
					keyhintShown = true;
					render();
				}, settings.keyhintDelay);
			}
		}
		const list = b.keyhint;
		if (!key || !keyhintShown) {
			list.classList.remove("open");
			return;
		}
		const rows = Object.entries(keymap)
			.filter(([keys]) => keys.startsWith(key + " "))
			.sort(([a], [b2]) => a.localeCompare(b2));
		if (list.dataset.for !== key) {
			list.dataset.for = key;
			list.replaceChildren();
			for (const [keys, command] of rows) {
				const k = document.createElement("span");
				const typed = document.createElement("span");
				typed.className = "typed";
				typed.textContent = tokens.join("");
				const rest = document.createElement("span");
				rest.className = "rest";
				rest.textContent = keys.split(" ").slice(tokens.length).join("");
				k.append(typed, rest);
				const c = document.createElement("span");
				c.textContent = command;
				list.append(k, c);
			}
		}
		list.classList.toggle("open", rows.length > 0);
		list.style.filter = b.box.style.filter;
	}

	// ---- find mode ---------------------------------------------------------------
	//
	// `/` opens a prompt in the bar; every match on the page is highlighted as
	// you type, the first one at or below where you were scrolled is the
	// current one (in orange) and is brought into view. Enter keeps the
	// highlights, and focuses the current match's link when it is inside one,
	// so a second Enter follows it; Escape puts the page back where it was.
	// performFind and performBackwardsFind step through the last search,
	// wrapping at the ends, and Escape in normal mode clears the highlights.
	// Lowercase searches ignore case, any capital makes them exact (smartcase).
	//
	// The matches are found in the page's text nodes rather than with
	// window.find, which moves the selection (and focus with it) out of the
	// prompt, and drawn with the CSS Custom Highlight API, which never touches
	// the page's DOM. Only the top document is searched: text in iframes, in
	// shadow roots, or drawn on a canvas (Google Docs) is not found.

	const FIND_SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA", "SELECT", "OPTION"]);
	const FIND_CSS = `
		::highlight(vimode-find) { background-color: #f9e2af; color: #1e1b22; }
		::highlight(vimode-find-current) { background-color: #fab387; color: #1e1b22; }
	`;
	// Highlights a range per match; past this many the page is not worth it.
	const FIND_LIMIT = 5000;
	let findQuery = "";
	let findMatches = [];
	let findIndex = -1;
	let findOrigin = null;
	let findStyle = null;
	let findFocused = null;

	// The page's visible text as one string, with where each text node starts
	// in it, so a match can span nodes ("foo<b>bar</b>").
	function pageText() {
		const nodes = [];
		let text = "";
		const visible = new Map();
		const root = document.body || document.documentElement;
		if (!root) return { nodes, text };
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
			acceptNode(node) {
				const el = node.parentElement;
				if (!el || FIND_SKIP.has(el.tagName)) return NodeFilter.FILTER_REJECT;
				let v = visible.get(el);
				if (v === undefined) {
					v = el.checkVisibility({ visibilityProperty: true });
					visible.set(el, v);
				}
				return v ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
			},
		});
		for (let n = walker.nextNode(); n; n = walker.nextNode()) {
			nodes.push({ node: n, start: text.length });
			text += n.data;
		}
		return { nodes, text };
	}

	function findAll(query) {
		if (!query) return [];
		const { nodes, text } = pageText();
		const exact = query !== query.toLowerCase();
		const hay = exact ? text : text.toLowerCase();
		const needle = exact ? query : query.toLowerCase();
		const ranges = [];
		let k = 0;
		for (let i = hay.indexOf(needle); i !== -1 && ranges.length < FIND_LIMIT; i = hay.indexOf(needle, i + needle.length)) {
			const end = i + needle.length;
			while (k + 1 < nodes.length && nodes[k + 1].start <= i) k++;
			let m = k;
			while (m + 1 < nodes.length && nodes[m + 1].start < end) m++;
			const r = document.createRange();
			r.setStart(nodes[k].node, i - nodes[k].start);
			r.setEnd(nodes[m].node, end - nodes[m].start);
			ranges.push(r);
		}
		return ranges;
	}

	function findStatus() {
		return findMatches.length ? `[${findIndex + 1}/${findMatches.length}]` : "";
	}

	function paintFind() {
		if (!findStyle) {
			findStyle = document.createElement("style");
			findStyle.textContent = FIND_CSS;
		}
		if (!findStyle.isConnected && document.documentElement) document.documentElement.append(findStyle);
		const current = new Highlight(...(findIndex >= 0 ? [findMatches[findIndex]] : []));
		current.priority = 1;
		CSS.highlights.set("vimode-find", new Highlight(...findMatches));
		CSS.highlights.set("vimode-find-current", current);
		render();
	}

	function clearFind() {
		findMatches = [];
		findIndex = -1;
		CSS.highlights.delete("vimode-find");
		CSS.highlights.delete("vimode-find-current");
		if (findStyle) findStyle.remove();
		unfocusFind();
		render();
	}

	// The link a match is in gets focus, as in Vimium, so Enter follows it;
	// the focus is taken back when the search moves on.
	function unfocusFind() {
		if (findFocused && document.activeElement === findFocused) findFocused.blur();
		findFocused = null;
	}

	function focusMatch() {
		unfocusFind();
		const r = findMatches[findIndex];
		const el = r && r.startContainer.parentElement;
		const link = el && el.closest("a[href], button, [role=link], [role=button]");
		if (link) {
			link.focus({ preventScroll: true });
			findFocused = link;
		}
	}

	function revealMatch() {
		const r = findMatches[findIndex];
		if (!r) return;
		const rect = r.getBoundingClientRect();
		// 20px is the bar.
		if (rect.top < 0 || rect.bottom > window.innerHeight - 20 || rect.left < 0 || rect.right > window.innerWidth) {
			r.startContainer.parentElement.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
		}
	}

	function openFind() {
		findOrigin = { x: window.scrollX, y: window.scrollY };
		clearFind();
		openPrompt("find");
	}

	// Incremental: each keystroke searches again from where the page was when
	// the prompt opened.
	function findType(query) {
		window.scrollTo({ left: findOrigin.x, top: findOrigin.y, behavior: "instant" });
		findMatches = findAll(query);
		findIndex = findMatches.findIndex((r) => r.getBoundingClientRect().top >= 0);
		if (findIndex === -1 && findMatches.length) findIndex = 0;
		revealMatch();
		paintFind();
	}

	function acceptFind() {
		const query = typed || findQuery;
		closeCommandLine();
		if (!query) return;
		findQuery = query;
		if (!typed) findType(query);
		if (!findMatches.length) {
			clearFind();
			flash(`Text not found: ${query}`);
			return;
		}
		focusMatch();
		render();
	}

	function cancelFind() {
		closeCommandLine();
		clearFind();
		if (findOrigin) window.scrollTo({ left: findOrigin.x, top: findOrigin.y, behavior: "instant" });
	}

	// n and N: the page may have changed since, so the search runs again and
	// picks up after the current match, or after the top of the screen when
	// that match is gone.
	function findNext(n, step) {
		if (!findQuery) {
			flash("No previous search");
			return;
		}
		const prev = findMatches[findIndex];
		findMatches = findAll(findQuery);
		if (!findMatches.length) {
			clearFind();
			flash(`Text not found: ${findQuery}`);
			return;
		}
		let i;
		if (prev && prev.startContainer.isConnected) {
			const after = (r) => r.compareBoundaryPoints(Range.START_TO_START, prev) > 0;
			const before = (r) => r.compareBoundaryPoints(Range.START_TO_START, prev) < 0;
			i = step > 0 ? findMatches.findIndex(after) : findMatches.findLastIndex(before);
		} else {
			i = step > 0
				? findMatches.findIndex((r) => r.getBoundingClientRect().top >= 0)
				: findMatches.findLastIndex((r) => r.getBoundingClientRect().bottom <= window.innerHeight - 20);
		}
		n -= 1;
		let wrapped = i === -1;
		if (i === -1) i = step > 0 ? 0 : findMatches.length - 1;
		for (; n > 0; n--) {
			const j = i + step;
			if (j < 0 || j >= findMatches.length) wrapped = true;
			i = (j + findMatches.length) % findMatches.length;
		}
		findIndex = i;
		revealMatch();
		paintFind();
		focusMatch();
		if (wrapped) flash(step > 0 ? "Search hit BOTTOM, continuing at TOP" : "Search hit TOP, continuing at BOTTOM");
	}

	findEscape = () => {
		if (!findMatches.length) return false;
		clearFind();
		return true;
	};

	// ---- the command line ---------------------------------------------------------
	//
	// qutebrowser's, cut down to commands: `:` (enterCommandMode) opens a
	// prompt in the bar with every command listed above it, the list narrows
	// as you type (each word must appear in a command's name or description,
	// matches in mauve), Tab and Shift-Tab (or the arrows, or Ctrl-N/Ctrl-P)
	// walk it and fill the prompt, Enter runs, Escape closes. The colours are
	// qutebrowser's completion ones from its config.py.
	//
	// The prompt is an input inside the bar's closed shadow root, so the page
	// sees keydowns bubbling out of it with the bar's host as their target.
	// Those are stopped at the window, before the page's own listeners can act
	// on them (a site's single-key shortcuts would otherwise fire as you
	// type); stopping propagation does not cancel the default action, so the
	// characters still land in the input.

	let commandOpen = false;
	// Which prompt is open: "command" (`:`) or "find" (`/`, see find mode).
	let promptKind = null;
	let selected = -1;
	let matches = [];
	// What was typed, as opposed to what Tab filled in: the list filters on
	// this, so walking it does not narrow it to the row just picked.
	let typed = "";

	function openPrompt(kind, value = "") {
		const b = bar();
		if (commandOpen) closeCommandLine();
		commandOpen = true;
		promptKind = kind;
		selected = -1;
		typed = value;
		urlQuery = null;
		urlCache.clear();
		tabList = null;
		b.input.value = value;
		b.promptPrefix.textContent = kind === "find" ? "/" : ":";
		render();
		renderCompletion();
		// Out of any iframe that had focus, or its keys would never reach the
		// prompt.
		leaveFrame();
		b.input.focus();
	}

	function openCommandLine() {
		openPrompt("command");
	}

	function closeCommandLine() {
		if (!commandOpen) return;
		commandOpen = false;
		promptKind = null;
		const b = bar();
		b.completion.classList.remove("open");
		if (b.input.matches(":focus")) b.input.blur();
		render();
	}

	// Each command's keys, as written in the config, for the list's right
	// column.
	function bindings() {
		const out = {};
		for (const [keys, command] of Object.entries(keymap)) {
			(out[command] = out[command] || []).push(keys.split(" ").join(""));
		}
		return out;
	}

	// A text node with every occurrence of the words wrapped in .match.
	function highlight(text, words) {
		const frag = document.createDocumentFragment();
		const lower = text.toLowerCase();
		const marks = new Array(text.length).fill(false);
		for (const w of words) {
			for (let i = lower.indexOf(w); w && i !== -1; i = lower.indexOf(w, i + 1)) {
				for (let j = i; j < i + w.length; j++) marks[j] = true;
			}
		}
		let i = 0;
		while (i < text.length) {
			let j = i;
			while (j < text.length && marks[j] === marks[i]) j++;
			const part = document.createTextNode(text.slice(i, j));
			if (marks[i]) {
				const span = document.createElement("span");
				span.className = "match";
				span.append(part);
				frag.append(span);
			} else {
				frag.append(part);
			}
			i = j;
		}
		return frag;
	}

	// ---- :open -------------------------------------------------------------
	//
	// qutebrowser's: `open <url or search>` in the command line, `open -t` for
	// a new tab. open and openInNewTab fill that in. While the line reads
	// "open ...", the list holds bookmarks and history matching the rest
	// (every word, in the URL or the title) instead of commands. Enter opens
	// the row picked, or else what was typed: an address goes straight
	// there, anything else to the browser's default search engine. Both
	// lists and the opening come from the background worker, which owns those
	// APIs.

	// "open -t foo bar" -> { newTab: true, text: "foo bar" }; null when the
	// line is not an open command.
	function openArgs(value) {
		const m = /^open\s(.*)$/s.exec(value);
		if (!m) return null;
		let text = m[1].trimStart();
		let newTab = false;
		if (text === "-t" || text.startsWith("-t ")) {
			newTab = true;
			text = text.slice(2).trimStart();
		}
		return { newTab, text };
	}

	let urlQuery = null;
	let urlResults = [];
	const urlCache = new Map();
	let deleting = false;

	// The browser address bar's inline completion: the rest of the address
	// you most likely mean ("yout" -> "youtube.com"), after the cursor and
	// selected, so typing on replaces it, Backspace drops it, and Right or End
	// keeps it. Enter opens the line as shown. Only while the line is still
	// exactly what was typed, with nothing picked from the list.
	function inlineComplete(completion) {
		const input = bar().input;
		if (!completion || deleting || selected !== -1 || input.value !== typed) return;
		if (input.selectionStart !== typed.length) return;
		const text = openArgs(vimodeExpandAlias(typed).line).text;
		const stripped = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^www\./i, "");
		if (!stripped || !completion.toLowerCase().startsWith(stripped.toLowerCase())) return;
		input.value = typed + completion.slice(stripped.length);
		input.setSelectionRange(typed.length, input.value.length);
	}

	function renderUrlCompletion(args) {
		const b = bar();
		const query = args.text.trim();
		if (query !== urlQuery) {
			urlQuery = query;
			// Until the new results arrive, the earlier ones that still match
			// stay up, taken from the longest query this one extends, so
			// deleting letters brings back rows that typing had filtered out.
			let base = urlResults;
			let baseLength = -1;
			for (const [q, items] of urlCache) {
				if (q.length > baseLength && query.startsWith(q)) [base, baseLength] = [items, q.length];
			}
			const words = query.toLowerCase().split(/\s+/).filter(Boolean);
			urlResults = base.filter((item) => words.every((w) => (item.url + " " + (item.title || "")).toLowerCase().includes(w)));
			try {
				chrome.runtime.sendMessage({ complete: query }).then((results) => {
					if (!results || !Array.isArray(results.items)) return;
					urlCache.set(query, results.items);
					if (urlQuery !== query || !commandOpen) return;
					urlResults = results.items;
					renderCompletion();
					inlineComplete(results.inline);
				}).catch(() => {});
			} catch {
				// The extension was reloaded or updated under this page.
				flash("vimode was updated: reload the page");
			}
		}
		matches = urlResults;
		renderItems(query);
	}

	// ---- :switchToTab -------------------------------------------------------
	//
	// Vim's :b. `switchToTab <text>` lists the open tabs with every word in
	// their URL or title, from the background worker, which owns the tabs
	// API. Enter switches to the row picked, or else the first match.

	// "switchToTab foo" -> "foo"; null when the line is not one.
	function tabArgs(value) {
		const m = /^switchToTab\s(.*)$/s.exec(value);
		return m ? m[1].trimStart() : null;
	}

	// Asked for once per prompt; null until then.
	let tabList = null;

	function renderTabCompletion(text) {
		if (!tabList) {
			tabList = [];
			chrome.runtime.sendMessage({ listTabs: true }).then((tabs) => {
				if (!Array.isArray(tabs) || !commandOpen) return;
				tabList = tabs;
				renderCompletion();
			}).catch(() => {});
		}
		const words = text.toLowerCase().split(/\s+/).filter(Boolean);
		matches = tabList.filter((item) => words.every((w) => (item.url + " " + item.title).toLowerCase().includes(w)));
		renderItems(text);
	}

	// Lists matches (URLs and titles, under their category) with the words of
	// query marked.
	function renderItems(query) {
		const words = query.toLowerCase().split(/\s+/).filter(Boolean);
		const list = bar().completion;
		list.replaceChildren();
		list.classList.add("urls");
		let category = null;
		matches.forEach((item, i) => {
			if (item.category !== category) {
				category = item.category;
				const head = document.createElement("div");
				head.className = "category";
				head.textContent = category;
				list.append(head);
			}
			const row = document.createElement("div");
			row.className = "row" + (i === selected ? " selected" : "");
			const u = document.createElement("span");
			u.className = "name";
			u.append(highlight(item.url, words));
			const t = document.createElement("span");
			t.className = "desc";
			t.append(highlight(item.title || "", words));
			row.append(u, t);
			list.append(row);
		});
		// Nothing matching shows no list at all, as in qutebrowser.
		list.classList.toggle("open", matches.length > 0);
		scrollToSelected(list);
	}

	// The picked row in view; with none picked (a new prompt, or just typed),
	// the top, headings included. The list keeps its scroll otherwise, even
	// across prompts.
	function scrollToSelected(list) {
		const row = list.querySelectorAll(".row")[selected];
		if (row) row.scrollIntoView({ block: "nearest" });
		else list.scrollTop = 0;
	}

	function renderCompletion() {
		const b = bar();
		const { head, line } = vimodeExpandAlias(typed);
		const args = openArgs(line);
		if (promptKind === "command" && args) {
			renderUrlCompletion(args);
			return;
		}
		urlQuery = null;
		const tabText = tabArgs(line);
		if (promptKind === "command" && tabText !== null) {
			renderTabCompletion(tabText);
			return;
		}
		b.completion.classList.remove("urls");
		const words = typed.trim().toLowerCase().split(/\s+/).filter(Boolean);
		matches = Object.entries(VIMODE_COMMANDS)
			.filter(([name]) => name !== "enterCommandMode")
			.filter(([name, { desc }]) => words.every((w) => (name + " " + desc).toLowerCase().includes(w)))
			.map(([name]) => name);
		// An alias typed in full puts the command it runs first.
		if (head) matches = [line, ...matches.filter((name) => name !== line)];
		const binds = bindings();
		const list = b.completion;
		list.replaceChildren();
		const category = document.createElement("div");
		category.className = "category";
		category.textContent = "Commands";
		list.append(category);
		matches.forEach((name, i) => {
			const row = document.createElement("div");
			row.className = "row" + (i === selected ? " selected" : "");
			const n = document.createElement("span");
			n.className = "name";
			n.append(highlight(name, words));
			const d = document.createElement("span");
			d.className = "desc";
			d.append(highlight(VIMODE_COMMANDS[name].desc, words));
			const k = document.createElement("span");
			k.className = "bind";
			k.textContent = (binds[name] || []).join(" ");
			row.append(n, d, k);
			list.append(row);
		});
		list.classList.toggle("open", promptKind === "command" && matches.length > 0);
		scrollToSelected(list);
	}

	function move(step) {
		if (!matches.length) return;
		select(selected === -1
			? (step > 0 ? 0 : matches.length - 1)
			: (selected + step + matches.length) % matches.length);
	}

	// Ctrl+D and Ctrl+U: half the visible rows at a time, stopping at the
	// ends rather than wrapping like Tab.
	function movePage(dir) {
		if (!matches.length) return;
		const row = bar().completion.querySelector(".row");
		const visible = row ? Math.floor(bar().completion.clientHeight / row.offsetHeight) : 10;
		const step = Math.max(1, Math.floor(visible / 2));
		const from = selected === -1 ? (dir > 0 ? -1 : matches.length) : selected;
		select(Math.min(matches.length - 1, Math.max(0, from + dir * step)));
	}

	// Picks row i and fills the prompt with it, as Tab does.
	function select(i) {
		selected = i;
		const { head, line } = vimodeExpandAlias(typed);
		const args = openArgs(line);
		bar().input.value = args
			? `${head || (args.newTab ? "open -t" : "open")} ${matches[i].url}`
			: tabArgs(line) !== null
			? `${head || "switchToTab"} ${matches[i].title || matches[i].url}`
			: matches[i];
		renderCompletion();
	}

	function accept() {
		const { head, line } = vimodeExpandAlias(bar().input.value);
		const args = openArgs(line);
		const tabText = tabArgs(line);
		// An alias with nothing after it, such as `tabe `, runs on its own.
		if (head && (args ? !args.text.trim() : tabText !== null && !tabText.trim())) {
			closeCommandLine();
			run(VIMODE_ALIASES[head].run, 1);
			return;
		}
		if (tabText !== null) {
			const picked = selected !== -1 && matches[selected] ? matches[selected].id : undefined;
			closeCommandLine();
			if (!tabText.trim()) return;
			chrome.runtime.sendMessage({ switchToTab: tabText, tabId: picked })
				.catch(() => false)
				.then((ok) => { if (!ok) flash(`No tab matches ${tabText.trim()}`); });
			return;
		}
		if (args) {
			const target = args.text.trim();
			// The picked row's title, kept with its count for the list.
			const picked = selected !== -1 && matches[selected] && matches[selected].url === target ? matches[selected].title : "";
			closeCommandLine();
			if (target) chrome.runtime.sendMessage({ open: target, newTab: args.newTab, title: picked || "" }).catch(() => {});
			return;
		}
		const typed = line.trim();
		const name = typed in VIMODE_COMMANDS ? typed
			: selected !== -1 ? matches[selected]
			: matches.length === 1 ? matches[0]
			: null;
		closeCommandLine();
		if (name) run(name, 1);
		else if (typed) flash(`No command: ${typed}`);
	}

	commandKey = (e) => {
		if (!commandOpen || e.target !== host) return false;
		const t = token(e);
		const handlers = promptKind === "find" ? {
			"<esc>": cancelFind,
			"<enter>": acceptFind,
		} : {
			"<esc>": closeCommandLine,
			"<enter>": accept,
			"<tab>": () => move(1),
			"<s-tab>": () => move(-1),
			"<down>": () => move(1),
			"<up>": () => move(-1),
			"<c-n>": () => move(1),
			"<c-p>": () => move(-1),
			"<c-d>": () => movePage(1),
			"<c-u>": () => movePage(-1),
		};
		if (t in handlers) {
			swallow(e);
			// See returnFocus.
			closingKeys.add(e.code);
			handlers[t]();
		} else {
			e.stopImmediatePropagation();
		}
		return true;
	};
	// The prompt and the help screen read keys here, in the top frame, so
	// they take focus out of any iframe that had it (Google Docs' editor
	// frame). Closing one with a key gives that focus back, once the key is
	// released: its keyup must not reach the page (Docs refocuses its editor
	// on one, which is insert mode), and without the focus back, keys typed
	// after `i` would never reach Docs.
	let returnFocus = null;
	const closingKeys = new Set();

	function leaveFrame() {
		const el = document.activeElement;
		if (el && el.tagName === "IFRAME") {
			returnFocus = el;
			el.blur();
		}
	}

	function restoreFocus() {
		const el = returnFocus;
		returnFocus = null;
		const active = document.activeElement;
		// Only if nothing has taken focus since (a field, a found link).
		if (el && el.isConnected && (!active || active === document.body)) el.focus({ preventScroll: true });
	}

	afterSwallowedKeyup = (e) => {
		if (closingKeys.delete(e.code)) restoreFocus();
	};
	for (const type of ["keypress", "keyup"]) {
		window.addEventListener(type, (e) => {
			if (commandOpen && e.target === host) e.stopImmediatePropagation();
		}, true);
	}
})();
