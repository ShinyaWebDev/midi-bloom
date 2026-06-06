// ═══════════════════════════════════════════════════════════════════
//  MIDI BLOOM  —  generative MIDI visualiser + synthesiser
//  Open in Chrome. Plug in a MIDI keyboard and play.
// ═══════════════════════════════════════════════════════════════════


// ─────────────────────────────────────────────────────────────────
//  AUDIO  (Tone.js)
//  AudioContext must be resumed after a user gesture; we call
//  Tone.start() on the very first MIDI message received.
// ─────────────────────────────────────────────────────────────────

let audioReady = false;
async function ensureAudio() {
  if (audioReady) return;
  await Tone.start();
  audioReady = true;
}

// Warm sine-pad PolySynth
const synth = new Tone.PolySynth(Tone.Synth, {
  oscillator: { type: 'sine' },
  envelope:   { attack: 0.04, decay: 0.35, sustain: 0.65, release: 2.2 }
});
synth.set({ volume: -10 });
synth.maxPolyphony = 32;

// Freeverb is algorithmic — no impulse file to load, instantly ready
const reverb = new Tone.Freeverb({ roomSize: 0.88, dampening: 3500 });
reverb.wet.value = 0.45;

// Short dotted-eighth tape echo
const delay = new Tone.FeedbackDelay({ delayTime: '8n.', feedback: 0.28 });
delay.wet.value = 0.14;

// synth → delay → reverb → speakers
synth.chain(delay, reverb, Tone.Destination);


// ─────────────────────────────────────────────────────────────────
//  PIANO KEY GEOMETRY
//  We pre-compute a fractional "white-key index" (wi) for every
//  MIDI note so we can quickly derive pixel positions at any width.
// ─────────────────────────────────────────────────────────────────

const MIDI_MIN  = 21;                         // A0
const MIDI_MAX  = 108;                        // C8
const BLACK_SET = new Set([1, 3, 6, 8, 10]); // semitone offsets → black key
const KEY_H     = 120;                        // keyboard strip height (px)

// keyInfo[note] = { isBlack, wi (fractional white-key index), hue }
const keyInfo = {};
let totalWhiteKeys = 0;

(function buildKeyInfo() {
  // First pass: assign sequential integer indices to white keys
  let w = 0;
  for (let n = MIDI_MIN; n <= MIDI_MAX; n++) {
    if (!BLACK_SET.has(n % 12)) {
      keyInfo[n] = { isBlack: false, wi: w++ };
    }
  }
  totalWhiteKeys = w; // 52 for a standard 88-key piano

  // Second pass: each black key sits between its two flanking white keys.
  // Using the average wi gives a fractional index centred on the boundary.
  for (let n = MIDI_MIN; n <= MIDI_MAX; n++) {
    if (BLACK_SET.has(n % 12)) {
      const l = keyInfo[n - 1]?.wi ?? 0;
      const r = keyInfo[n + 1]?.wi ?? l + 1;
      keyInfo[n] = { isBlack: true, wi: (l + r) / 2 };
    }
  }

  // Hue: sweep from blue-purple (low notes) to orange-red (high notes)
  for (let n = MIDI_MIN; n <= MIDI_MAX; n++) {
    keyInfo[n].hue = ((n - MIDI_MIN) / (MIDI_MAX - MIDI_MIN) * 300 + 180) % 360;
  }
})();

// Pixel width of one white key
function wkw() { return width / totalWhiteKeys; }

// Horizontal centre of any MIDI note's key on screen
function noteX(n) { return keyInfo[n] ? (keyInfo[n].wi + 0.5) * wkw() : 0; }


// ─────────────────────────────────────────────────────────────────
//  PARTICLES
// ─────────────────────────────────────────────────────────────────

const MAX_PARTICLES = 1500;
const particles = [];

let bendMode = 'swirl';
let bendIntensity = 1;
let browserSound = true;
let soundBend = true;
let mouseBendEnabled = true;
let mouseBendActive = false;
let mouseBendPower = 1;
let lastSynthDetune = null;
const pointerHeldNotes = new Map(); // pointerId → midiNote

function bendAmount(rawValue = pitchBend) {
  return Math.max(-1, Math.min(1, rawValue * bendIntensity));
}

function bendHueShift(note) {
  const b = bendAmount();
  if (bendMode === 'color') return b * 150;
  if (bendMode === 'supernova') return b * 95;
  return b * 55;
}

class Particle {
  // drift=false → sharp outward burst on note attack
  // drift=true  → slow dreamy float while note is held
  constructor(x, y, hue, velocity, drift) {
    this.x   = x;
    this.y   = y;
    this.hue = hue;

    if (drift) {
      // Gentle upward wander with slight sway
      const a = -Math.PI / 2 + (Math.random() - 0.5) * 0.9;
      const s = 0.3 + Math.random() * 0.8;
      this.vx    = Math.cos(a) * s;
      this.vy    = Math.sin(a) * s;
      this.r     = 1.5 + Math.random() * 3.5;
      this.alpha = 80 + Math.random() * 90;
      this.fade  = 0.4 + Math.random() * 0.6;
    } else {
      // Velocity-scaled burst across the upper hemisphere
      const a = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 0.85;
      const s = (velocity / 127) * 9 * (0.35 + Math.random() * 0.9);
      this.vx    = Math.cos(a) * s;
      this.vy    = Math.sin(a) * s;
      this.r     = 2 + (velocity / 127) * 11 * Math.random();
      this.alpha = 155 + (velocity / 127) * 100;
      this.fade  = 1.2 + Math.random() * 2.0;
    }
  }

  update() {
    const bend = bendAmount();
    const absBend = Math.abs(bend);

    if (absBend > 0.01 && bendMode === 'swirl') {
      const angle = bend * 0.062;
      const c = Math.cos(angle), s = Math.sin(angle);
      const nvx = this.vx * c - this.vy * s;
      const nvy = this.vx * s + this.vy * c;
      this.vx = nvx;
      this.vy = nvy;
    }

    if (absBend > 0.01 && bendMode === 'wind') {
      this.vx += bend * 0.22;
      this.vy -= absBend * 0.07;
    }

    if (absBend > 0.01 && bendMode === 'color') {
      this.hue = (this.hue + bend * 1.4 + 360) % 360;
      this.vx += Math.sin(frameCount * 0.06 + this.y * 0.015) * bend * 0.045;
    }

    if (absBend > 0.2 && bendMode === 'supernova') {
      const dx = this.x - width / 2;
      const dy = this.y - (height - KEY_H);
      const d = Math.max(40, Math.hypot(dx, dy));
      this.vx += (dx / d) * absBend * 0.18;
      this.vy += (dy / d) * absBend * 0.10 - absBend * 0.05;
    }

    if (absBend > 0.85 && (bendMode === 'swirl' || bendMode === 'supernova')) {
      this.vx += (Math.random() - 0.5) * 1.6;
      this.vy += (Math.random() - 0.5) * 1.6;
    }

    this.vx  *= 0.984;
    // Multiply then subtract: gives a terminal upward velocity of ~-3 px/frame
    this.vy   = this.vy * 0.99 - 0.03;
    this.x   += this.vx;
    this.y   += this.vy;
    this.alpha -= this.fade;
  }

  draw() {
    if (this.alpha <= 0) return;
    const a = this.alpha;
    noStroke();
    // Three concentric layers: wide haze, mid halo, bright core
    fill(this.hue, 72, 100, a * 0.20); ellipse(this.x, this.y, this.r * 5.5);
    fill(this.hue, 68, 100, a * 0.50); ellipse(this.x, this.y, this.r * 2.2);
    fill(this.hue, 50, 100, a);        ellipse(this.x, this.y, this.r);
  }

  isDead() { return this.alpha <= 0; }
}

// Burst of particles on note-on, count and size driven by velocity.
// Hue is nudged by current pitch bend so colour shifts as you bend.
function spawnBurst(note, velocity) {
  if (!keyInfo[note]) return;
  const x   = noteX(note);
  const y   = height - KEY_H + 2;
  const hue = (keyInfo[note].hue + bendHueShift(note) + 360) % 360;
  const count = Math.floor(5 + (velocity / 127) * 28);
  for (let i = 0; i < count && particles.length < MAX_PARTICLES; i++) {
    particles.push(new Particle(x, y, hue, velocity, false));
  }
}

// Single slow-drift particle, called repeatedly while a note is held.
// Also picks up the bend-hue shift.
function spawnDrift(note) {
  if (!keyInfo[note] || particles.length >= MAX_PARTICLES) return;
  const x   = noteX(note) + (Math.random() - 0.5) * wkw() * 0.7;
  const y   = height - KEY_H + 2;
  const hue = (keyInfo[note].hue + bendHueShift(note) + 360) % 360;
  particles.push(new Particle(x, y, hue, 64, true));
}


// ─────────────────────────────────────────────────────────────────
//  MIDI
// ─────────────────────────────────────────────────────────────────

let deviceName  = 'Waiting for MIDI device… computer keys work too';
let midiAccess  = null;
const heldNotes = new Map(); // midiNote → velocity
const computerHeldKeys = new Map(); // KeyboardEvent.code → midiNote
const heldComputerBends = new Set(); // ArrowLeft / ArrowRight
const COMPUTER_KEY_STEPS = {
  KeyA: 0,
  KeyW: 1,
  KeyS: 2,
  KeyE: 3,
  KeyD: 4,
  KeyF: 5,
  KeyT: 6,
  KeyG: 7,
  KeyY: 8,
  KeyH: 9,
  KeyU: 10,
  KeyJ: 11,
  KeyK: 12
};
const COMPUTER_KEY_LABELS = new Map(Object.entries(COMPUTER_KEY_STEPS).map(([code, step]) => [step, code.slice(3)]));
let computerOctave = 4; // A/W/S row starts on C4
let computerBend = 0;

// Pitch bend: -1.0 (full down) to +1.0 (full up), 0 = centre
let pitchBend   = 0;
// Low-pass filtered version used to drive smooth visual effects
let pbSmooth    = 0;

function onMidiMsg(ev) {
  const [status, note, vel] = ev.data;
  const cmd = status & 0xf0;

  if      (cmd === 0x90 && vel > 0)                     onNoteOn(note, vel);
  else if (cmd === 0x80 || (cmd === 0x90 && vel === 0)) onNoteOff(note);
  else if (cmd === 0xE0) {
    // Pitch bend: data bytes are LSB (note) and MSB (vel)
    // Combined 14-bit value, 8192 = centre, range 0–16383
    pitchBend = (((vel << 7) | note) - 8192) / 8192;
    computerBend = 0;
  }
}

function onNoteOn(note, vel) {
  if (heldNotes.has(note)) return; // already down, ignore duplicate
  heldNotes.set(note, vel);
  spawnBurst(note, vel);
  if (!browserSound) return;
  ensureAudio();
  try {
    synth.triggerAttack(Tone.Frequency(note, 'midi').toNote(), Tone.now(), vel / 127);
  } catch (_) {} // swallow polyphony overflow
}

function onNoteOff(note) {
  if (!heldNotes.has(note)) return;
  heldNotes.delete(note);
  if (!browserSound) return;
  try {
    synth.triggerRelease(Tone.Frequency(note, 'midi').toNote(), Tone.now());
  } catch (_) {}
}

function computerNoteForCode(code) {
  if (!(code in COMPUTER_KEY_STEPS)) return null;
  return 12 * (computerOctave + 1) + COMPUTER_KEY_STEPS[code];
}

function shouldIgnoreComputerKey(ev) {
  const tag = document.activeElement?.tagName;
  const interactive = tag === 'SELECT' || tag === 'INPUT' || tag === 'TEXTAREA';
  return ev.metaKey || ev.ctrlKey || ev.altKey || interactive;
}

function onComputerKeyDown(ev) {
  if (shouldIgnoreComputerKey(ev)) return;

  if (ev.code === 'ArrowLeft' || ev.code === 'ArrowRight') {
    ev.preventDefault();
    heldComputerBends.add(ev.code);
    updateComputerBend();
    return;
  }

  if (ev.code === 'KeyZ' || ev.code === 'KeyX') {
    ev.preventDefault();
    changeComputerOctave(ev.code === 'KeyX' ? 1 : -1);
    return;
  }

  const note = computerNoteForCode(ev.code);
  if (note === null || ev.repeat || computerHeldKeys.has(ev.code)) return;
  ev.preventDefault();
  computerHeldKeys.set(ev.code, note);
  onNoteOn(note, 96);
}

function onComputerKeyUp(ev) {
  if (ev.code === 'ArrowLeft' || ev.code === 'ArrowRight') {
    ev.preventDefault();
    heldComputerBends.delete(ev.code);
    updateComputerBend();
    return;
  }

  const note = computerHeldKeys.get(ev.code);
  if (note === undefined) return;
  ev.preventDefault();
  computerHeldKeys.delete(ev.code);
  onNoteOff(note);
}

function releaseComputerKeys() {
  for (const note of computerHeldKeys.values()) {
    onNoteOff(note);
  }
  computerHeldKeys.clear();
  heldComputerBends.clear();
  updateComputerBend();
}

function releasePointerNotes() {
  for (const note of pointerHeldNotes.values()) {
    onNoteOff(note);
  }
  pointerHeldNotes.clear();
}

function changeComputerOctave(delta) {
  computerOctave = Math.max(1, Math.min(7, computerOctave + delta));
  refreshDeviceName();
}

function updateComputerBend() {
  if (heldComputerBends.has('ArrowLeft') && !heldComputerBends.has('ArrowRight')) {
    computerBend = -1;
  } else if (heldComputerBends.has('ArrowRight') && !heldComputerBends.has('ArrowLeft')) {
    computerBend = 1;
  } else {
    computerBend = 0;
  }
  pitchBend = computerBend;
  updateComputerBendButtons();
}

function setMouseBendFromPointer() {
  const horizontal = constrain(map(mouseX, 0, width, -1, 1), -1, 1);
  const verticalPower = constrain(map(mouseY, height, 0, 0.45, 1.35), 0.45, 1.35);
  mouseBendPower = verticalPower;
  pitchBend = constrain(horizontal * verticalPower, -1, 1);
}

async function initMIDI() {
  if (!navigator.requestMIDIAccess) {
    deviceName = `Web MIDI not supported · computer keys A-K · octave ${computerOctave}`;
    return;
  }
  try {
    midiAccess = await navigator.requestMIDIAccess({ sysex: false });

    // Attach to all currently connected inputs
    for (const input of midiAccess.inputs.values()) {
      input.onmidimessage = onMidiMsg;
    }
    refreshDeviceName();

    // Hot-plug: device connected or disconnected at any time
    midiAccess.onstatechange = ev => {
      const port = ev.port;
      if (port.type !== 'input') return;
      if (port.state === 'connected') {
        port.onmidimessage = onMidiMsg;
      } else {
        // Release any notes still held on the removed device
        for (const n of [...heldNotes.keys()]) onNoteOff(n);
        pitchBend = 0; // reset bend in case the device left it stuck
        pbSmooth  = 0;
      }
      refreshDeviceName();
    };
  } catch (err) {
    deviceName = `MIDI access denied · computer keys A-K · octave ${computerOctave}`;
    console.warn('MIDI init:', err);
  }
}

function refreshDeviceName() {
  if (!midiAccess) {
    deviceName = `Computer keys A-K · octave ${computerOctave}`;
    return;
  }

  const connected = [...midiAccess.inputs.values()].filter(i => i.state === 'connected');
  deviceName = connected.length
    ? connected.map(i => i.name).join('  ·  ')
    : `No MIDI device · computer keys A-K · octave ${computerOctave}`;
}


// ─────────────────────────────────────────────────────────────────
//  p5.js SKETCH
// ─────────────────────────────────────────────────────────────────

function setup() {
  createCanvas(windowWidth, windowHeight);
  colorMode(HSB, 360, 100, 100, 255);
  background(0, 0, 2); // deep near-black starting canvas
  frameRate(60);
  textFont('monospace');
  initBendControls();
  initComputerKeyboard();
  initMIDI();
}

function draw() {
  if (mouseBendActive) setMouseBendFromPointer();
  updateSynthBend();

  // ── Smooth the pitch bend value for visual effects ───────────────
  // Raw MIDI value drives particle motion; pbSmooth drives larger
  // visual effects so they ease in and out gracefully.
  pbSmooth += (pitchBend - pbSmooth) * 0.12;

  // ── Motion trail: near-black overlay fades old frames slowly ─────
  colorMode(RGB, 255);
  noStroke();
  fill(0, 0, 4, 20);
  rect(0, 0, width, height);

  colorMode(HSB, 360, 100, 100, 255);

  drawBendWash();

  // ── Emit drift particles from currently held notes ───────────────
  for (const note of heldNotes.keys()) {
    if (Math.random() < 0.38) spawnDrift(note);
  }

  // ── Particle layer with mode-specific bend motion ────────────────
  push();
  const { x: wobbleX, y: wobbleY } = bendLayerOffset();
  translate(wobbleX, wobbleY);
  for (let i = particles.length - 1; i >= 0; i--) {
    particles[i].update();
    particles[i].draw();
    if (particles[i].isDead()) particles.splice(i, 1);
  }
  pop();

  drawGhostPitch();
  drawLightningStretch();
  drawSupernovaRings();
  drawMouseBendGuide();

  // ── Stable keyboard strip and UI (not affected by wobble) ────────
  drawKeyboard();
  drawBendGauge();

  // ── Device name — subtle, bottom-left ────────────────────────────
  colorMode(RGB, 255);
  noStroke();
  fill(180, 190, 220, 55);
  textSize(11);
  textAlign(LEFT, BOTTOM);
  text(deviceName, 12, height - KEY_H - 6);
}

function initBendControls() {
  const modeSelect = document.getElementById('bendMode');
  const intensitySlider = document.getElementById('bendIntensity');
  const soundToggle = document.getElementById('browserSound');
  const soundBendToggle = document.getElementById('soundBend');
  const mouseToggle = document.getElementById('mouseBend');

  if (modeSelect) {
    bendMode = modeSelect.value;
    modeSelect.addEventListener('change', () => {
      bendMode = modeSelect.value;
    });
  }

  if (intensitySlider) {
    bendIntensity = Number(intensitySlider.value);
    intensitySlider.addEventListener('input', () => {
      bendIntensity = Number(intensitySlider.value);
    });
  }

  if (soundToggle) {
    browserSound = soundToggle.checked;
    soundToggle.addEventListener('change', () => {
      browserSound = soundToggle.checked;
      if (browserSound) {
        attackHeldBrowserNotes();
      } else {
        releaseAllBrowserNotes();
        resetSynthBend();
      }
    });
  }

  if (soundBendToggle) {
    soundBend = soundBendToggle.checked;
    soundBendToggle.addEventListener('change', () => {
      soundBend = soundBendToggle.checked;
      if (!soundBend) resetSynthBend();
    });
  }

  if (mouseToggle) {
    mouseBendEnabled = mouseToggle.checked;
    mouseToggle.addEventListener('change', () => {
      mouseBendEnabled = mouseToggle.checked;
      if (!mouseBendEnabled) stopMouseBend();
    });
  }
}

function initComputerKeyboard() {
  window.addEventListener('keydown', onComputerKeyDown);
  window.addEventListener('keyup', onComputerKeyUp);
  window.addEventListener('blur', releaseComputerKeys);
  window.addEventListener('blur', releasePointerNotes);
  initComputerControlButtons();
}

function initComputerControlButtons() {
  const octaveDown = document.getElementById('octaveDown');
  const octaveUp = document.getElementById('octaveUp');
  const bendDown = document.getElementById('bendDown');
  const bendUp = document.getElementById('bendUp');

  octaveDown?.addEventListener('click', () => changeComputerOctave(-1));
  octaveUp?.addEventListener('click', () => changeComputerOctave(1));
  bindHoldButton(bendDown, 'ArrowLeft');
  bindHoldButton(bendUp, 'ArrowRight');
}

function bindHoldButton(button, code) {
  if (!button) return;

  const start = ev => {
    ev.preventDefault();
    heldComputerBends.add(code);
    updateComputerBend();
  };

  const stop = ev => {
    ev.preventDefault();
    heldComputerBends.delete(code);
    updateComputerBend();
  };

  button.addEventListener('pointerdown', start);
  button.addEventListener('pointerup', stop);
  button.addEventListener('pointercancel', stop);
  button.addEventListener('pointerleave', stop);
}

function updateComputerBendButtons() {
  document.getElementById('bendDown')?.classList.toggle('is-active', computerBend < 0);
  document.getElementById('bendUp')?.classList.toggle('is-active', computerBend > 0);
}

function pointerIsInControlPanel() {
  return document.elementFromPoint(mouseX, mouseY)?.closest?.('.bend-panel');
}

function pointerNoteAt(x, y) {
  const ky = height - KEY_H;
  if (y < ky || y > height) return null;

  const kw = wkw();
  const bkw = kw * 0.58;
  const bkh = KEY_H * 0.62;

  for (let n = MIDI_MIN; n <= MIDI_MAX; n++) {
    const k = keyInfo[n];
    if (!k.isBlack) continue;
    const cx = (k.wi + 0.5) * kw;
    if (x >= cx - bkw / 2 && x <= cx + bkw / 2 && y >= ky && y <= ky + bkh) {
      return n;
    }
  }

  for (let n = MIDI_MIN; n <= MIDI_MAX; n++) {
    const k = keyInfo[n];
    if (k.isBlack) continue;
    const keyX = k.wi * kw;
    if (x >= keyX && x <= keyX + kw && y >= ky && y <= height) {
      return n;
    }
  }

  return null;
}

function playPointerNote(pointerId, x, y) {
  const note = pointerNoteAt(x, y);
  if (note === null) return false;

  const previousNote = pointerHeldNotes.get(pointerId);
  if (previousNote === note) return true;
  if (previousNote !== undefined) onNoteOff(previousNote);

  pointerHeldNotes.set(pointerId, note);
  onNoteOn(note, 104);
  return true;
}

function releasePointerNote(pointerId) {
  const note = pointerHeldNotes.get(pointerId);
  if (note === undefined) return;
  pointerHeldNotes.delete(pointerId);
  onNoteOff(note);
}

function stopMouseBend() {
  mouseBendActive = false;
  pitchBend = computerBend;
}

function mousePressed() {
  if (pointerIsInControlPanel()) return;
  if (playPointerNote('mouse', mouseX, mouseY)) return;
  if (!mouseBendEnabled) return;
  mouseBendActive = true;
  setMouseBendFromPointer();
}

function mouseDragged() {
  if (pointerHeldNotes.has('mouse')) {
    playPointerNote('mouse', mouseX, mouseY);
    return false;
  }
}

function mouseReleased() {
  releasePointerNote('mouse');
  if (mouseBendActive) stopMouseBend();
}

function touchStarted() {
  if (pointerIsInControlPanel()) return true;

  let played = false;
  for (const t of touches) {
    played = playPointerNote(t.id, t.x, t.y) || played;
  }

  if (!played && mouseBendEnabled) {
    mouseBendActive = true;
    setMouseBendFromPointer();
  }

  return !played && !mouseBendActive;
}

function touchMoved() {
  let played = false;
  for (const t of touches) {
    if (pointerHeldNotes.has(t.id)) {
      played = playPointerNote(t.id, t.x, t.y) || played;
    }
  }

  if (!played && mouseBendActive) setMouseBendFromPointer();
  return !played && !mouseBendActive;
}

function touchEnded() {
  const activeTouchIds = new Set(touches.map(t => t.id));
  for (const pointerId of [...pointerHeldNotes.keys()]) {
    if (typeof pointerId === 'number' && !activeTouchIds.has(pointerId)) {
      releasePointerNote(pointerId);
    }
  }

  if (!touches.length && mouseBendActive) stopMouseBend();
}

function drawMouseBendGuide() {
  if (!mouseBendActive) return;

  const b = bendAmount(pbSmooth);
  const ab = Math.abs(b);
  const hue = b > 0 ? 42 : 205;

  noFill();
  stroke(hue, 70, 100, 90 + ab * 90);
  strokeWeight(1.5 + mouseBendPower);
  line(width / 2, height - KEY_H - 18, mouseX, mouseY);

  noStroke();
  fill(hue, 70, 100, 35 + ab * 55);
  ellipse(mouseX, mouseY, 70 + ab * 70);
  fill(hue, 30, 100, 170);
  ellipse(mouseX, mouseY, 10 + ab * 16);
}

async function attackHeldBrowserNotes() {
  if (!heldNotes.size) return;
  await ensureAudio();
  for (const [note, vel] of heldNotes) {
    try {
      synth.triggerAttack(Tone.Frequency(note, 'midi').toNote(), Tone.now(), vel / 127);
    } catch (_) {}
  }
}

function releaseAllBrowserNotes() {
  for (const note of heldNotes.keys()) {
    try {
      synth.triggerRelease(Tone.Frequency(note, 'midi').toNote(), Tone.now());
    } catch (_) {}
  }
}

function updateSynthBend() {
  if (!browserSound || !soundBend) return;
  const detuneCents = Math.round(pbSmooth * 200); // +/- 2 semitones
  if (detuneCents === lastSynthDetune) return;
  lastSynthDetune = detuneCents;
  try {
    synth.set({ detune: detuneCents });
  } catch (_) {}
}

function resetSynthBend() {
  lastSynthDetune = 0;
  try {
    synth.set({ detune: 0 });
  } catch (_) {}
}

function bendLayerOffset() {
  const b = bendAmount(pbSmooth);
  const ab = Math.abs(b);

  if (bendMode === 'swirl') {
    return {
      x: b * Math.sin(frameCount * 0.28) * 24,
      y: b * Math.sin(frameCount * 0.19) * 9
    };
  }

  if (bendMode === 'wind') {
    return {
      x: b * Math.sin(frameCount * 0.16) * 12,
      y: -ab * Math.sin(frameCount * 0.11) * 7
    };
  }

  if (bendMode === 'supernova') {
    return {
      x: (Math.random() - 0.5) * ab * 14,
      y: (Math.random() - 0.5) * ab * 10
    };
  }

  return { x: 0, y: 0 };
}

function drawBendWash() {
  const b = bendAmount(pbSmooth);
  const ab = Math.abs(b);
  if (ab < 0.05) return;

  noStroke();

  if (bendMode === 'color') {
    const hue = (frameCount * 0.8 + b * 160 + 360) % 360;
    fill(hue, 70, 90, ab * 34);
    rect(0, 0, width, height);
    fill((hue + 85) % 360, 55, 100, ab * 20);
    rect(0, 0, width, height);
  }

  if (bendMode === 'wind') {
    const hue = b > 0 ? 175 : 250;
    for (let i = 0; i < 9; i++) {
      const y = ((frameCount * (1.2 + ab * 4) + i * height / 8) % height);
      fill(hue, 60, 100, ab * 18);
      rect(0, y, width, 2 + ab * 5);
    }
  }

  if (bendMode === 'supernova' && ab > 0.28) {
    const glow = Math.pow(ab, 1.5);
    const hue = b > 0 ? 28 : 205;
    fill(hue, 72, 100, glow * 42);
    rect(0, 0, width, height);
  }
}

function drawGhostPitch() {
  if (bendMode !== 'ghost') return;
  const b = bendAmount(pbSmooth);
  const ab = Math.abs(b);
  if (ab < 0.03) return;

  noStroke();
  for (const [note, vel] of heldNotes) {
    const x = noteX(note);
    const ghostX = x + b * wkw() * 7;
    const y = height - KEY_H - 68 - ab * 34;
    const hue = (keyInfo[note].hue + b * 120 + 360) % 360;
    const r = 14 + (vel / 127) * 22 + ab * 24;

    fill(hue, 65, 100, ab * 45);
    ellipse(ghostX, y, r * 4.8);
    fill(hue, 80, 100, ab * 120);
    ellipse(ghostX, y, r * 1.8);
    fill(hue, 35, 100, ab * 210);
    ellipse(ghostX, y, r * 0.55);

    stroke(hue, 50, 100, ab * 80);
    strokeWeight(1.2);
    line(x, height - KEY_H + 2, ghostX, y);
  }
}

function drawLightningStretch() {
  if (bendMode !== 'lightning') return;
  const b = bendAmount(pbSmooth);
  const ab = Math.abs(b);
  if (ab < 0.05) return;

  noFill();
  for (const note of heldNotes.keys()) {
    const x1 = noteX(note);
    const y1 = height - KEY_H + 2;
    const x2 = x1 + b * wkw() * 10;
    const y2 = y1 - 90 - ab * 90;
    const hue = b > 0 ? 48 : 205;

    for (let bolt = 0; bolt < 3; bolt++) {
      stroke(hue, 45 + bolt * 18, 100, ab * (78 - bolt * 18));
      strokeWeight(3 - bolt * 0.8);
      beginShape();
      for (let i = 0; i <= 6; i++) {
        const t = i / 6;
        const x = lerp(x1, x2, t) + (Math.random() - 0.5) * 18 * ab;
        const y = lerp(y1, y2, t) + Math.sin(t * Math.PI) * -32 * ab + (Math.random() - 0.5) * 16 * ab;
        vertex(x, y);
      }
      endShape();
    }
  }
}

function drawSupernovaRings() {
  if (bendMode !== 'supernova') return;
  const b = bendAmount(pbSmooth);
  const ab = Math.abs(b);
  if (ab < 0.15) return;

  noFill();
  for (const [note, vel] of heldNotes) {
    const x = noteX(note);
    const y = height - KEY_H - 12;
    const hue = (keyInfo[note].hue + b * 90 + frameCount * 0.8 + 360) % 360;

    for (let i = 0; i < 4; i++) {
      const pulse = (frameCount * (2.2 + ab * 2.4) + i * 36) % 150;
      const r = pulse * (0.8 + vel / 180) * ab;
      stroke(hue, 65, 100, (1 - pulse / 150) * ab * 145);
      strokeWeight(1.4 + ab * 2.6);
      ellipse(x, y, r * 2.4, r * 1.05);
    }
  }
}

// Glowing dot that slides left/right above the keyboard,
// swelling in size as the bend wheel is pushed further.
function drawBendGauge() {
  if (Math.abs(pbSmooth) < 0.02) return;

  colorMode(HSB, 360, 100, 100, 255);
  noStroke();

  const hue  = pbSmooth > 0 ? 35 : 215;           // warm up / cool down
  const cx   = width / 2 + pbSmooth * width * 0.2; // slides left or right
  const cy   = height - KEY_H - 14;
  const r    = 5 + Math.abs(pbSmooth) * 22;
  const ab   = Math.abs(pbSmooth);

  fill(hue, 70, 100, ab * 90);   ellipse(cx, cy, r * 3.5); // outer glow
  fill(hue, 80, 100, ab * 180);  ellipse(cx, cy, r);        // core
  // Faint centre anchor dot so you can see where 0 is
  fill(0, 0, 60, 60);
  ellipse(width / 2, cy, 4);
}

function drawKeyboard() {
  const kw  = wkw();
  const ky  = height - KEY_H;
  const bkw = kw    * 0.58;  // black key width (fraction of white key width)
  const bkh = KEY_H * 0.62;  // black key height (fraction of total strip)

  colorMode(HSB, 360, 100, 100, 255);
  strokeWeight(0.5);

  // ── White keys (back layer) ───────────────────────────────────
  for (let n = MIDI_MIN; n <= MIDI_MAX; n++) {
    const k = keyInfo[n];
    if (k.isBlack) continue;
    stroke(0, 0, 18, 255);
    if (heldNotes.has(n)) {
      fill(k.hue, 85, 100, 255); // full hue when pressed
    } else {
      fill(0, 0, 92, 255);       // near-white at rest
    }
    rect(k.wi * kw, ky, kw - 1, KEY_H - 1, 0, 0, 3, 3);
  }

  // ── Black keys (front layer, drawn after white so they overlap) ─
  noStroke();
  for (let n = MIDI_MIN; n <= MIDI_MAX; n++) {
    const k = keyInfo[n];
    if (!k.isBlack) continue;
    const cx = (k.wi + 0.5) * kw; // pixel centre of this black key
    if (heldNotes.has(n)) {
      fill(k.hue, 90, 100, 255);
    } else {
      fill(0, 0, 7, 255);          // near-black at rest
    }
    rect(cx - bkw / 2, ky, bkw, bkh, 0, 0, 3, 3);
  }

  drawComputerKeyLabels();
}

function drawComputerKeyLabels() {
  const kw = wkw();
  const ky = height - KEY_H;
  const baseNote = 12 * (computerOctave + 1);

  textAlign(CENTER, CENTER);
  textSize(11);
  textStyle(BOLD);

  for (const [step, label] of COMPUTER_KEY_LABELS) {
    const note = baseNote + step;
    const k = keyInfo[note];
    if (!k) continue;

    const x = noteX(note);
    const y = k.isBlack ? ky + KEY_H * 0.46 : ky + KEY_H * 0.82;
    const active = heldNotes.has(note);
    const badgeSize = k.isBlack ? Math.min(22, kw * 0.72) : Math.min(25, kw * 0.82);
    const hue = (k.hue + 28) % 360;

    strokeWeight(active ? 2 : 1.2);
    if (k.isBlack) {
      stroke(hue, 70, 100, active ? 245 : 170);
      fill(hue, active ? 80 : 45, active ? 100 : 26, active ? 245 : 230);
    } else {
      stroke(hue, 80, active ? 100 : 85, active ? 250 : 200);
      fill(hue, active ? 76 : 55, active ? 100 : 98, active ? 245 : 225);
    }

    ellipse(x, y, badgeSize);

    noStroke();
    fill(k.isBlack ? 0 : 225, k.isBlack ? 0 : 40, k.isBlack ? 100 : 16, active ? 255 : 235);
    text(label, x, y);
  }

  textStyle(NORMAL);
}

function windowResized() {
  resizeCanvas(windowWidth, windowHeight);
}
