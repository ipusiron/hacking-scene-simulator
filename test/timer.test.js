const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const Scenes = require('../scenes.js');

const source = readFileSync(join(__dirname, '..', 'script.js'), 'utf8');

// Advance the clock without delivering callbacks to model a suspended event loop.
// This tests the actual playback code, not a second countdown implementation.
function player(limit = 30, scene = 'linux') {
    let now = 1000000;
    let nextId = 0;
    const pending = new Map();
    const listeners = { document: new Map(), window: new Map() };
    function element() {
        const classes = new Set();
        return {
            value: '', style: {}, children: [], textContent: '',
            appendChild(child) { this.children.push(child); },
            replaceChildren() { this.children = []; },
            classList: {
                add(name) { classes.add(name); },
                remove(name) { classes.delete(name); },
                contains(name) { return classes.has(name); }
            }
        };
    }
    const elements = new Map(['sceneContent', 'sceneSelector', 'simulator', 'timerDisplay',
        'exitHint', 'timeLimit', 'soundEffect'].map(id => [id, element()]));
    elements.get('timeLimit').value = String(limit);
    elements.get('soundEffect').value = 'off';
    function schedule(kind, callback, delay) {
        const id = ++nextId;
        pending.set(id, { kind, callback, delay });
        return id;
    }
    const document = {
        visibilityState: 'visible', body: element(), documentElement: element(),
        addEventListener(name, callback) { listeners.document.set(name, callback); },
        getElementById(id) { return elements.get(id); },
        createElement: element
    };
    const context = vm.createContext({
        Scenes, Date: class extends Date { static now() { return now; } },
        I18n: { t(key, values) { return key === 'timer.remaining' ? values.time : key; } },
        document, navigator: { maxTouchPoints: 0 },
        window: {
            addEventListener(name, callback) { listeners.window.set(name, callback); },
            scrollTo() {}, innerWidth: 320, innerHeight: 900, matchMedia() { return { matches: false }; }
        },
        setTimeout: (callback, delay) => schedule('timeout', callback, delay),
        setInterval: (callback, delay) => schedule('interval', callback, delay),
        requestAnimationFrame: callback => schedule('frame', callback, 16),
        clearTimeout: id => pending.delete(id), clearInterval: id => pending.delete(id),
        cancelAnimationFrame: id => pending.delete(id)
    });
    vm.runInContext(source, context);
    const run = code => vm.runInContext(code, context);
    const start = (nextLimit = limit, nextScene = scene) => {
        elements.get('timeLimit').value = String(nextLimit);
        context.nextScene = nextScene;
        run('startScene(nextScene)');
    };
    start();
    return {
        pending, elements, document, run, start,
        advance(ms) { now += ms; },
        callback() { return [...pending.values()].find(timer => timer.kind === 'interval')?.callback; },
        tick() { this.callback()?.(); },
        emit(target, name) { listeners[target].get(name)?.(); },
        remaining() { return elements.get('timerDisplay').textContent; },
        playing() { return document.body.classList.contains('is-playing'); }
    };
}

test('countdown uses elapsed time and rounds a partial second up', () => {
    const p = player();
    assert.equal(p.remaining(), '0:30');
    for (const [elapsed, expected] of [[999, '0:30'], [1, '0:29'], [11501, '0:18'], [17498, '0:01']]) {
        p.advance(elapsed);
        p.tick();
        assert.equal(p.remaining(), expected);
        assert.equal(p.playing(), true);
    }
    p.advance(1);
    p.tick();
    assert.equal(p.remaining(), '0:00');
    assert.equal(p.playing(), false);
    assert.equal(p.pending.size, 0);
});

for (const { id } of Scenes.SCENES) {
    test(id + ': a single callback after 35 seconds ends a 30-second scene', () => {
        const p = player(30, id);
        const stale = p.callback();
        p.advance(35000);
        p.tick();
        assert.equal(p.playing(), false);
        assert.equal(p.remaining(), '0:00');
        assert.equal(p.pending.size, 0, 'all line, restart, interval and frame callbacks are cancelled');
        stale();
        p.advance(60000);
        p.emit('window', 'pageshow');
        assert.equal(p.playing(), false);
        assert.equal(p.remaining(), '0:00');
        assert.equal(p.pending.size, 0);
    });
}

test('visible return and pageshow update the deadline without an interval callback', () => {
    const p = player();
    p.document.visibilityState = 'hidden';
    p.advance(12501);
    p.emit('document', 'visibilitychange');
    assert.equal(p.remaining(), '0:30');
    p.document.visibilityState = 'visible';
    p.emit('document', 'visibilitychange');
    assert.equal(p.remaining(), '0:18');
    p.advance(18000);
    p.emit('window', 'pageshow');
    assert.equal(p.playing(), false);
    assert.equal(p.remaining(), '0:00');
    assert.equal(p.pending.size, 0);
});

test('stopping, starting again and selecting unlimited playback clear the old deadline', () => {
    const p = player();
    const stale = p.callback();
    p.advance(10000);
    p.run('stopScene()');
    assert.equal(p.pending.size, 0);
    p.advance(25000);
    stale();
    assert.equal(p.playing(), false);
    p.start(60, 'nmap');
    assert.equal(p.remaining(), '1:00');
    p.advance(10000);
    p.tick();
    assert.equal(p.remaining(), '0:50');
    p.start(0, 'retro');
    p.advance(120000);
    stale();
    p.emit('document', 'visibilitychange');
    p.emit('window', 'pageshow');
    assert.equal(p.callback(), undefined);
    assert.equal(p.playing(), true);
    assert.equal(p.elements.get('timerDisplay').classList.contains('is-visible'), false);
});

test('language redraw and a text-scene loop do not restart the countdown', () => {
    const p = player(30, 'metasploit');
    p.advance(12000);
    p.run('refreshDynamicText()');
    assert.equal(p.remaining(), '0:18');
    let looped = false;
    for (let step = 0; step < 100 && !looped; step++) {
        const [id, timer] = [...p.pending.entries()].find(([, timer]) => timer.kind === 'timeout');
        p.pending.delete(id);
        timer.callback();
        looped = timer.delay === 5000;
    }
    assert.equal(looped, true);
    p.advance(18000);
    p.tick();
    assert.equal(p.playing(), false);
    assert.equal(p.pending.size, 0);
});
