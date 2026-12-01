// BrickBreaker3D - Manifold Audio Edition
// Complete 3D game engine with physics and rendering

let scene, camera, renderer, controls;
let gameActive = false, gamePaused = false;
let gameMode = 'easy'; // 'easy', 'hard', 'multi2', 'multi3', 'multi4'
let raycaster, floorPlane;

// ── GameKernel adapter (slice 3 of the per-game kernel rollout) ─────────
// In hybrid mode the client owns physics; the kernel runs alongside as the
// authoritative score / lives / level ledger. Activation requires a live
// MultiplayerClient (set via setMultiplayerClient from play.html) and the
// presence of window.KGKernelClient. If either is missing the calls are
// no-ops, so offline solo play continues unchanged.
let _bbMpClient = null;
let _bbKernelClient = null;
let _bbKernelActive = false;
function setMultiplayerClient(client) {
    _bbMpClient = client || null;
    if (_bbKernelClient) { try { _bbKernelClient.destroy(); } catch (_) { } }
    _bbKernelClient = null;
    _bbKernelActive = false;
    if (!client || typeof window === 'undefined' || typeof window.KGKernelClient !== 'function') return;
    _bbKernelClient = new window.KGKernelClient({
        client,
        myUserId: client.userId != null ? String(client.userId) : null,
    });
    _bbKernelClient.on('active', () => { _bbKernelActive = true; });
    _bbKernelClient.on('legacy', () => { _bbKernelActive = false; });
    _bbKernelClient.on('error', (e) => console.warn('[bb3d-kernel] rejected', e));
}
function _bbEmit(type, payload) {
    if (!_bbKernelActive || !_bbKernelClient) return;
    try { _bbKernelClient.send(type, payload || {}); }
    catch (err) { console.warn('[bb3d-kernel] send failed', type, err); }
}
if (typeof window !== 'undefined') window.BBSetMultiplayer = setMultiplayerClient;

// Real-time reflections (lightweight, updated intermittently)
let reflectCubeRT = null;
let reflectCubeCam = null;
let __reflectFrame = 0;
// Manifold-driven constants (defaults below; overwritten from
// manifold.game.json `params` at window.load — see loadManifoldParams).
let REFLECTION_RES = 128;
let REFLECTION_UPDATE_EVERY = 8;

// Game objects
let balls = [], paddles = [], bricks = [], players = [];
// Transient wall-impact rings (created on every wall/ceiling bounce so the
// player sees where contact happened on the otherwise glassy surfaces).
let wallImpacts = [];
const IMPACT_LIFETIME = 0.42;     // seconds before the ring is removed
const IMPACT_GROW = 3.4;          // final radius multiplier over lifetime

// ─────────────────────────────────────────────────────────────────
// MANIFOLD-DERIVED CONSTANTS
//
// Every numeric constant below comes from a single seed (1/φ by
// default) walked through the recursive ladder defined in
// manifold_seed.js — "x is the seed, xy is the expression, x/y is
// the bloom, z is the next x in the higher plane".
//
// If the seed module isn't loaded (e.g. running this file in
// isolation), we fall back to the original hand-tuned values so the
// game still boots.  Production loads manifold_seed.js first.
// ─────────────────────────────────────────────────────────────────
const __SEED_K = (typeof window !== 'undefined' && window.BBSeed && window.BBSeed.k) || {};
const __pick = (key, fallback) => (key in __SEED_K ? __SEED_K[key] : fallback);

const BRICK_COLORS = __SEED_K.brickColors || {
    red: 0xcc2222, orange: 0xcc7700, yellow: 0xbbbb00, green: 0x22aa22
};
const PLAYER_COLORS = __SEED_K.playerColors || [0x00ccff, 0xff3366, 0x39ff14, 0xffaa00];
const CHROME = __SEED_K.chromeColors || {
    cyan: 0x00ffff, dark: 0x0a0a1a, floor: 0x0b1025,
    wall: 0x88ccff, glowA: 0xff00ff, glowB: 0x8a2be2
};
const STAR_COLORS = __SEED_K.starColors || [0x00ffff, 0x39ff14, 0xbf00ff, 0xffee00, 0xffffff];
const COLORS = { cyan: CHROME.cyan, dark: CHROME.dark };
let PHI = __pick('phi', 1.618);
let BALL_RADIUS = __pick('ballRadius', 1);
let PADDLE_RADIUS = __pick('paddleRadius', 4.5);
let PADDLE_THICKNESS = __pick('paddleThickness', 0.85);
const PADDLE_BEVEL = 0.94; // top radius ratio to create a subtle bevel
const MOBILE_INPUT = {
    enabled: (typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || ''))
        || (typeof window !== 'undefined' && 'ontouchstart' in window && window.innerWidth < 1024),
    touchActive: false,
    touchNormX: 0,
    paddleTargetX: 0,
    paddleTargetZ: 0,
    _paddleAnchorX: 0,              // paddle X at touchdown — drag is relative to this
    _paddleAnchorZ: 0,
    _paddleStartClientX: 0,         // finger X at touchdown
    _paddleStartClientY: 0,
    _paddleSensitivity: 1,          // world-units per CSS pixel, recomputed per touchdown
    _paddleSensitivityZ: 1,
    tiltEnabled: false,
    cameraTouchEnabled: false,
    stickActive: false,
    stickX: 0,
    stickZ: 0,
    stickAnchorX: 0,
    stickAnchorZ: 0,
    stickPointerId: null,
    controlTrayHeight: 92,
    tiltNormX: 0,
    tiltMode: 'paddle', // 'paddle' | 'camera'
    paddleTouchId: null,
    cameraTouchId: null,
    cameraTouchActive: false,
    tiltNormYaw: 0,
    tiltNormPitch: 0,
    tiltNeutralGamma: null,
    tiltNeutralBeta: null,
};

// Ball speeds (φ-scaled — coefficients come from the seed ladder).
// Ladder: easy → hard ratio ≈ φ (0.24/0.15 = 1.6 ≈ φ). Max = 0.50*φ ≈ 0.81.
// Raised across the board. The red layer boost below was already working; the
// problem was the speed it was boosting FROM, which made the long climb through
// green, yellow and orange a slog. The easy to hard ratio stays near phi.
let SPEED_EASY = __pick('speedEasyPhi', 0.23) * PHI;
let SPEED_HARD = __pick('speedHardPhi', 0.34) * PHI;
let SPEED_MULTI = __pick('speedMultiPhi', 0.28) * PHI;

// Ball dynamics (pseudo-physics) — ALL derived from the seed.
const GRAVITY = __pick('gravity', 0.00075);
const FREE_FLIGHT_DRAG = __pick('freeFlightDrag', 0.99935);
// The floor matters as much as the start: drag and brick absorption pull the
// ball down toward this value, and it was low enough to feel like wading.
let MIN_BALL_SPEED = __pick('minBallSpeedPhi', 0.20) * PHI;
let MAX_BALL_SPEED = __pick('maxBallSpeedPhi', 0.50) * PHI;
// Boost per bounce: was 1.035/1.06 (compounded to 4-31× after many bounces).
// Now 1.008/1.013 — 100 bounces ≈ 2.2× which feels earned, not runaway.
const WALL_BOOST = __pick('wallBoost', 1.008);
const CEILING_BOOST = __pick('ceilingBoost', 1.013);
const WALL_BOOST_ADD = __pick('wallBoostAdd', 0.001);
const CEILING_BOOST_ADD = __pick('ceilingBoostAdd', 0.002);
const BRICK_ABSORB_BASE = __pick('brickAbsorbBase', 0.968);
const BRICK_ABSORB_SPEED_FACTOR = __pick('brickAbsorbSpeedFactor', 0.08);
const BRICK_DEFLECT = __pick('brickDeflect', 0.030);
const WALL_DEFLECT = __pick('wallDeflect', 0.012);
const TURBULENCE_DECAY = __pick('turbulenceDecay', 0.987);
const TURBULENCE_MAX = __pick('turbulenceMax', 0.08);
const TURBULENCE_BRICK_ADD = __pick('turbulenceBrickAdd', 0.022);
const TURBULENCE_WALL_ADD = __pick('turbulenceWallAdd', 0.010);

const PADDLE_LAUNCH_EASY = __pick('paddleLaunchEasy', 0.22);
const PADDLE_LAUNCH_HARD = __pick('paddleLaunchHard', 0.28);
const PADDLE_LAUNCH_MULTI = __pick('paddleLaunchMulti', 0.25);
const FINAL_LAYER_INDEX = 0;
// √φ ≈ 1.272 — still golden-ratio derived but half the spike of the old φ = 1.618.
const FINAL_LAYER_SPEED_MULT = __pick('finalLayerSpeedMult', 1.272);
const PADDLE_SHRINK_FACTOR = __pick('paddleShrinkFactor', 0.628);
// Paddle motion is integrated in seconds so mouse, touch, keyboard, and impact
// response feel consistent across refresh rates.
const PADDLE_KEY_SPEED = __pick('paddleKeySpeed', 0.85);
const PADDLE_MAX_SPEED = __pick('paddleMaxSpeed', 42);
const PADDLE_ACCELERATION = __pick('paddleAcceleration', 160);
const PADDLE_STEERING_GAIN = __pick('paddleSteeringGain', 9);
const PADDLE_COLLISION_RESTITUTION = __pick('paddleCollisionRestitution', 0.72);
// Bots react with a short tracking delay and have a lower top speed than a
// human-controlled paddle, leaving room for a clean dodge or interception.
const AI_PADDLE_SPEED_RATIO = __pick('aiPaddleSpeedRatio', 0.68);
const AI_PADDLE_RESPONSE = __pick('aiPaddleResponse', 5.0);
const AI_PADDLE_AIM_ERROR = __pick('aiPaddleAimError', 1.1);

function fib1to4(n) {
    // Fibonacci starting at F1=1, F2=1
    switch (n) {
        case 1: return 1;
        case 2: return 1;
        case 3: return 2;
        case 4: return 3;
        default: return 1;
    }
}
// Spin physics constants
const MAGNUS_STRENGTH = __pick('magnusStrength', 0.002);  // how much spin curves the ball per frame
const SPIN_DECAY = __pick('spinDecay', 0.998);            // spin friction per frame (slow decay)
const SPIN_TRANSFER = __pick('spinTransfer', 0.3);        // how much tangential collision force becomes spin

function clampBallEnergyAndSpeed(ball) {
    if (!ball || !ball.velocity) return;
    ball.baseSpeed = THREE.MathUtils.clamp(ball.baseSpeed ?? SPEED_EASY, MIN_BALL_SPEED, MAX_BALL_SPEED);
    const spd = ball.velocity.length();
    if (spd > 0.0001) ball.velocity.multiplyScalar(ball.baseSpeed / spd);
}

// A ball travelling upward must always carry enough vertical speed to reach the
// ceiling, if nothing is in the way.
//
// Without this it could bleed energy on a wall, arc over short of the stack, and
// fall back to the paddle having achieved nothing. That is not a difficulty
// setting, it is a dead rally, and it happened most often right after a wall
// bounce near the floor, which is exactly when the player has least control.
//
// Ballistics: to climb h under constant gravity g needs vy >= sqrt(2*g*h). The
// margin covers the per frame drag that the closed form ignores. Only the
// VERTICAL component is raised; the speed clamp afterwards keeps total speed
// where it belongs, so the ball trades a little horizontal for the climb rather
// than being handed free energy.
const CEILING_REACH_MARGIN = __pick('ceilingReachMargin', 1.08);

function ceilingReachSpeed(fromY) {
    const ceilingY = HALF_H - BALL_RADIUS;
    const h = ceilingY - fromY;
    if (h <= 0) return 0;
    return Math.sqrt(2 * GRAVITY * h) * CEILING_REACH_MARGIN;
}

function ensureCeilingReach(ball) {
    if (!ball || !ball.velocity) return;
    if (ball.velocity.y <= 0) return;            // falling: gravity is doing its job
    const need = ceilingReachSpeed(ball.position.y);
    if (ball.velocity.y < need) ball.velocity.y = need;
    // The clamp normalises to baseSpeed, so baseSpeed itself has to be able to
    // contain that vertical component or the normalisation would shrink it back.
    if (ball.baseSpeed < need) ball.baseSpeed = Math.min(MAX_BALL_SPEED, need);
}

function nudgeVelocity(ball, amount) {
    if (!ball || !ball.velocity) return;
    ball.velocity.x += (Math.random() - 0.5) * amount;
    ball.velocity.y += (Math.random() - 0.5) * (amount * 0.35);
    ball.velocity.z += (Math.random() - 0.5) * amount;
}

function setPaddlePenalty(playerIdx, isShrunk) {
    const paddle = paddles[playerIdx];
    if (!paddle) return;
    const ratio = isShrunk ? PADDLE_SHRINK_FACTOR : 1;
    paddle.paddleRadius = paddle.baseRadius * ratio;
    paddle.scale.x = ratio;
    paddle.scale.z = ratio;
}

function guessBallIntercept(ball, paddleY) {
    // A bot makes a rough visual guess: choose a short look-ahead from the
    // ball's height band, then add uncertainty. It does not solve a ballistic
    // landing time or account for upcoming wall/brick bounces, so its estimate
    // can be late or off target like a human read.
    const height = Math.max(0, ball.position.y - paddleY);
    const lookAhead = height > HALF_H * 1.3 ? 22
        : height > HALF_H * 0.65 ? 16
            : height > HALF_H * 0.25 ? 10 : 5;
    const frames = Math.max(2, lookAhead + (Math.random() - 0.5) * lookAhead * 0.7);
    const uncertainty = 0.8 + height * 0.035 + (ball.turbulence || 0) * 12;
    return {
        x: ball.position.x + ball.velocity.x * frames + (Math.random() - 0.5) * uncertainty,
        z: ball.position.z + ball.velocity.z * frames + (Math.random() - 0.5) * uncertainty,
        height,
    };
}

// Legacy per-layer boosts replaced by final-layer one-time boost (see brick collision logic).

// Dynamic arena dimensions — wider with more paddles, height stays fixed
let ARENA_HEIGHT = 50;  // always 50 tall
let ARENA_WIDTH = 50;     // X and Z — grows with player count
let HALF_H = 25;          // half height (constant)
let HALF_W = 25;          // half width (dynamic)
let WALL_INNER = 24;      // ball bounce boundary
let PADDLE_Y = -24.5;     // paddle Y position
let PADDLE_BOUND = 20;    // paddle movement clamp

function setArenaSize(numPlayers) {
    // 1 player: 50, 2: 60, 3: 70, 4: 80
    ARENA_WIDTH = 50 + (numPlayers - 1) * 10;
    HALF_W = ARENA_WIDTH / 2;
    WALL_INNER = HALF_W - 1;
    PADDLE_BOUND = HALF_W - 5;
}

function fitCameraToArena() {
    if (!camera || !controls) return;
    const canvas = renderer && renderer.domElement;
    const aspect = Math.max(0.6, canvas
        ? canvas.clientWidth / Math.max(1, canvas.clientHeight)
        : window.innerWidth / Math.max(1, window.innerHeight));
    const vFov = THREE.MathUtils.degToRad(camera.fov);
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * aspect);
    // Margin, not decoration. The fit was arithmetically right and still framed
    // the arena too tightly to play: a 6 unit border around a 50 to 80 unit
    // arena leaves the walls at the very edge of the screen, so players had to
    // pull the camera back themselves before they could see what they were
    // doing. This starts them where they were dragging it to anyway.
    const halfW = HALF_W * 1.28 + 10;
    const halfH = HALF_H * 1.28 + 10;
    const distByW = halfW / Math.tan(hFov / 2);
    const distByH = halfH / Math.tan(vFov / 2);
    const dist = Math.max(distByW, distByH, 72);
    // Start level with the middle of the brick stack. This keeps the brick
    // faces square to the view instead of showing broad top surfaces; orbit
    // remains available so each player can choose a different angle.
    const { topLayerY, layerStride } = brickMetrics();
    const brickCenterY = topLayerY - 1.5 * layerStride;
    camera.position.set(0, brickCenterY, dist);
    controls.target.set(0, brickCenterY, 0);
}

// Arena meshes that get rebuilt per game
let arenaObjects = [];

// Initialize Three.js scene (once)
function initScene() {
    const canvas = document.getElementById('canvas');

    scene = new THREE.Scene();
    scene.background = new THREE.Color(COLORS.dark);
    scene.fog = new THREE.Fog(COLORS.dark, 120, 400);

    // Camera
    camera = new THREE.PerspectiveCamera(50, canvas.clientWidth / canvas.clientHeight, 0.1, 1000);
    // Starting point only; fitCameraToArena() sets the real distance once the
    // arena size is known. Kept in step with it so the first frame is not a jump.
    camera.position.set(0, -2, 120);
    camera.lookAt(0, -3, 0);

    // Renderer
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    renderer.setSize(canvas.clientWidth, canvas.clientHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.outputEncoding = THREE.sRGBEncoding;
    renderer.physicallyCorrectLights = true;

    // Manifold-derived PMREM env — supplies image-based lighting so PBR
    // bricks/balls read with depth even before the live CubeCamera primes.
    if (typeof ManifoldEnvironment !== 'undefined') {
        ManifoldEnvironment.bind(renderer, scene, { seed: 'brickbreaker', palette: 'arena', size: 64 });
    }

    // OrbitControls
    controls = new THREE.OrbitControls(camera, renderer.domElement);
    controls.mouseButtons = {
        LEFT: null,
        MIDDLE: THREE.MOUSE.PAN,
        RIGHT: THREE.MOUSE.ROTATE
    };
    controls.enableRotate = true;
    controls.minPolarAngle = 0.04;
    controls.maxPolarAngle = Math.PI - 0.04;
    controls.rotateSpeed = 1.6;
    controls.enableDamping = true;
    controls.dampingFactor = 0.16;
    controls.minDistance = 40;
    controls.maxDistance = 250;
    controls.target.set(0, 0, 0);
    // Mobile: we handle one-finger orbit with our own gesture zone so paddle and camera
    // controls never fight each other. Keep two-finger pinch zoom via OrbitControls.
    if (MOBILE_INPUT.enabled && THREE.TOUCH) {
        controls.touches = {
            ONE: THREE.TOUCH.NONE,
            TWO: THREE.TOUCH.DOLLY_ROTATE,
        };
    }

    raycaster = new THREE.Raycaster();
    floorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), HALF_H - 0.5);

    initReflections();

    // Lighting
    const ambientLight = new THREE.AmbientLight(0xffffff, 0.5);
    scene.add(ambientLight);
    const dirLight = new THREE.DirectionalLight(0xffffff, 0.8);
    dirLight.position.set(10, 60, 20);
    dirLight.castShadow = true;
    dirLight.shadow.mapSize.set(2048, 2048);
    dirLight.shadow.bias = -0.0002;
    dirLight.shadow.normalBias = 0.02;
    dirLight.shadow.camera.near = 1;
    dirLight.shadow.camera.far = 220;
    dirLight.shadow.camera.left = -70;
    dirLight.shadow.camera.right = 70;
    dirLight.shadow.camera.top = 70;
    dirLight.shadow.camera.bottom = -70;
    scene.add(dirLight);
    const fillLight = new THREE.DirectionalLight(0xffffff, 0.3);
    fillLight.position.set(-10, 0, 50);
    scene.add(fillLight);

    createStarfield();

    // Build initial arena for solo
    buildArena(1);

    // Prime reflections once so reflective materials aren't black on first frame
    if (reflectCubeCam) {
        reflectCubeCam.position.set(0, 0, 0);
        reflectCubeCam.update(renderer, scene);
    }

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('resize', onWindowResize);
    if (MOBILE_INPUT.enabled) {
        initMobileControls();
        onWindowResize();
    }
}

function initMobileControls() {
    if (document.getElementById('bb-mobile-controls')) return;

    const wrap = document.createElement('div');
    wrap.id = 'bb-mobile-controls';
    wrap.style.cssText = 'position:fixed;left:0;right:0;bottom:0;height:92px;z-index:140;display:flex;gap:8px;align-items:center;padding:7px 10px;background:linear-gradient(180deg,rgba(5,13,27,.88),rgba(5,13,27,.98));border-top:1px solid rgba(0,255,204,.22);touch-action:none;';
    const joystick = document.createElement('button');
    joystick.id = 'bb-paddle-stick';
    joystick.type = 'button';
    joystick.setAttribute('aria-label', 'Virtual paddle control. Drag the knob to move the paddle.');
    joystick.style.cssText = 'position:relative;flex:0 0 78px;width:78px;height:78px;padding:0;border:2px solid rgba(0,255,204,.7);border-radius:50%;background:radial-gradient(circle,rgba(15,49,65,.92),rgba(4,15,28,.96));box-shadow:inset 0 0 14px rgba(0,255,204,.14);touch-action:none;';
    const stickCenter = document.createElement('span');
    stickCenter.style.cssText = 'position:absolute;left:50%;top:50%;width:5px;height:5px;border-radius:50%;background:rgba(143,255,234,.7);transform:translate(-50%,-50%);';
    const stickKnob = document.createElement('span');
    stickKnob.id = 'bb-paddle-stick-knob';
    stickKnob.style.cssText = 'position:absolute;left:50%;top:50%;width:30px;height:30px;border:1px solid rgba(160,255,239,.85);border-radius:50%;background:radial-gradient(circle at 35% 30%,rgba(120,255,232,.78),rgba(0,96,89,.9));box-shadow:0 0 12px rgba(0,255,204,.42);transform:translate(-50%,-50%);pointer-events:none;';
    joystick.append(stickCenter, stickKnob);
    const tiltBtn = document.createElement('button');
    tiltBtn.id = 'bb-tilt-btn';
    tiltBtn.textContent = 'TILT: OFF';
    tiltBtn.style.cssText = 'height:40px;padding:0 10px;border:1px solid rgba(0,255,204,.55);background:rgba(4,20,34,.82);color:#00ffcc;border-radius:10px;font:700 11px Rajdhani,sans-serif;touch-action:manipulation;';

    const gyroModeBtn = document.createElement('button');
    gyroModeBtn.id = 'bb-gyro-mode-btn';
    gyroModeBtn.textContent = 'TILT: PADDLE';
    gyroModeBtn.style.cssText = 'height:40px;padding:0 10px;border:1px solid rgba(0,255,204,.45);background:rgba(4,20,34,.72);color:#9ffff0;border-radius:10px;font:700 11px Rajdhani,sans-serif;touch-action:manipulation;';

    const viewBtn = document.createElement('button');
    viewBtn.id = 'bb-view-btn';
    viewBtn.textContent = 'VIEW: PADDLE';
    viewBtn.style.cssText = 'height:40px;padding:0 10px;border:1px solid rgba(180,120,255,.55);background:rgba(20,8,34,.82);color:#d9c1ff;border-radius:10px;font:700 11px Rajdhani,sans-serif;touch-action:manipulation;';

    const imuSupported = (typeof window !== 'undefined') && (typeof DeviceOrientationEvent !== 'undefined');
    if (controls && THREE.TOUCH) {
        controls.touches = { ONE: null, TWO: THREE.TOUCH.DOLLY_ROTATE };
    }

    const modeLabel = document.createElement('div');
    modeLabel.id = 'bb-input-mode';
    modeLabel.style.cssText = 'margin-left:auto;max-width:34vw;padding:6px 8px;border-radius:8px;border:1px solid rgba(0,255,204,.35);background:rgba(4,20,34,.5);color:#9ffff0;font:700 10px Rajdhani,sans-serif;letter-spacing:.04em;line-height:1.25;';
    const setModeLabel = (isImu, tiltMode = MOBILE_INPUT.tiltMode) => {
        const touchMode = MOBILE_INPUT.cameraTouchEnabled ? 'Touch playfield to orbit' : 'Drag the circle to move';
        const tiltHint = isImu ? (tiltMode === 'camera' ? 'Tilt orbits camera' : (MOBILE_INPUT.stickActive ? 'Circle overrides tilt' : 'Tilt moves paddle')) : 'Circle stays outside playfield';
        modeLabel.textContent = `${touchMode} · ${tiltHint}`;
        modeLabel.style.color = isImu ? '#b8ffe8' : '#9ffff0';
        modeLabel.style.borderColor = isImu ? 'rgba(100,255,220,.75)' : 'rgba(0,255,204,.45)';
    };
    setModeLabel(false);
    wrap.appendChild(joystick);
    wrap.appendChild(tiltBtn);
    wrap.appendChild(gyroModeBtn);
    wrap.appendChild(viewBtn);
    wrap.appendChild(modeLabel);
    document.body.appendChild(wrap);

    // A fixed Wally-style circle in the reserved strip controls the paddle
    // without a finger covering the arena. Releasing holds the last position.
    const readStick = (event) => {
        const rect = joystick.getBoundingClientRect();
        const radius = rect.width * 0.34;
        let dx = event.clientX - (rect.left + rect.width / 2);
        let dy = event.clientY - (rect.top + rect.height / 2);
        const rawDistance = Math.hypot(dx, dy);
        const distance = Math.min(rawDistance, radius);
        if (rawDistance > radius) { dx *= radius / rawDistance; dy *= radius / rawDistance; }
        const dead = radius * 0.12;
        const adjusted = Math.max(0, Math.hypot(dx, dy) - dead) / Math.max(1, radius - dead);
        const norm = Math.min(1, adjusted);
        const angleScale = distance > dead ? norm / distance : 0;
        MOBILE_INPUT.stickX = dx * angleScale;
        MOBILE_INPUT.stickZ = dy * angleScale;
        stickKnob.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
    };
    joystick.addEventListener('pointerdown', (event) => {
        if (!gameActive || !paddles[0]) return;
        event.preventDefault();
        MOBILE_INPUT.stickPointerId = event.pointerId;
        MOBILE_INPUT.stickActive = true;
        MOBILE_INPUT.stickAnchorX = paddles[0].position.x;
        MOBILE_INPUT.stickAnchorZ = paddles[0].position.z;
        joystick.setPointerCapture(event.pointerId);
        readStick(event);
        setModeLabel(MOBILE_INPUT.tiltEnabled, MOBILE_INPUT.tiltMode);
    });
    joystick.addEventListener('pointermove', (event) => {
        if (!MOBILE_INPUT.stickActive || event.pointerId !== MOBILE_INPUT.stickPointerId) return;
        event.preventDefault();
        readStick(event);
    });
    const releaseStick = (event) => {
        if (!MOBILE_INPUT.stickActive || (event && event.pointerId !== MOBILE_INPUT.stickPointerId)) return;
        MOBILE_INPUT.stickActive = false;
        MOBILE_INPUT.stickPointerId = null;
        MOBILE_INPUT.stickX = 0;
        MOBILE_INPUT.stickZ = 0;
        stickKnob.style.transform = 'translate(-50%,-50%)';
        setModeLabel(MOBILE_INPUT.tiltEnabled, MOBILE_INPUT.tiltMode);
    };
    joystick.addEventListener('pointerup', releaseStick);
    joystick.addEventListener('pointercancel', releaseStick);
    joystick.addEventListener('lostpointercapture', releaseStick);

    viewBtn.addEventListener('click', () => {
        MOBILE_INPUT.cameraTouchEnabled = !MOBILE_INPUT.cameraTouchEnabled;
        if (controls && THREE.TOUCH) {
            controls.touches = {
                ONE: MOBILE_INPUT.cameraTouchEnabled ? THREE.TOUCH.ROTATE : null,
                TWO: THREE.TOUCH.DOLLY_ROTATE,
            };
        }
        viewBtn.textContent = MOBILE_INPUT.cameraTouchEnabled ? 'VIEW: ORBIT' : 'VIEW: PADDLE';
        setModeLabel(MOBILE_INPUT.tiltEnabled);
    });

    const onTilt = (ev) => {
        if (!MOBILE_INPUT.tiltEnabled || !Number.isFinite(ev.gamma)) return;
        if (MOBILE_INPUT.tiltNeutralGamma == null) {
            MOBILE_INPUT.tiltNeutralGamma = ev.gamma;
            MOBILE_INPUT.tiltNeutralBeta = Number.isFinite(ev.beta) ? ev.beta : 0;
            MOBILE_INPUT.tiltNormX = 0;
            return;
        }
        const dgPaddle = ev.gamma - MOBILE_INPUT.tiltNeutralGamma;
        const deadZone = 2.5;
        const fullTilt = 25;
        const activeTilt = Math.sign(dgPaddle) * Math.max(0, Math.abs(dgPaddle) - deadZone);
        MOBILE_INPUT.tiltNormX = Math.max(-1, Math.min(1, activeTilt / (fullTilt - deadZone)));
        const dg = ev.gamma - MOBILE_INPUT.tiltNeutralGamma;
        const db = Number.isFinite(ev.beta) ? ev.beta - MOBILE_INPUT.tiltNeutralBeta : 0;
        MOBILE_INPUT.tiltNormYaw = Math.max(-1, Math.min(1, dg / 26));
        MOBILE_INPUT.tiltNormPitch = Math.max(-1, Math.min(1, db / 26));
    };

    if (!imuSupported) {
        tiltBtn.textContent = 'TOUCH';
        tiltBtn.disabled = true;
        gyroModeBtn.disabled = true;
        gyroModeBtn.style.opacity = '0.65';
        tiltBtn.style.opacity = '0.65';
        tiltBtn.title = 'Tilt sensing is unavailable. Use the circle control outside the playfield.';
        gyroModeBtn.title = 'IMU not available.';
        setModeLabel(false);
    }

    gyroModeBtn.addEventListener('click', () => {
        MOBILE_INPUT.tiltMode = (MOBILE_INPUT.tiltMode === 'paddle') ? 'camera' : 'paddle';
        gyroModeBtn.textContent = MOBILE_INPUT.tiltMode === 'camera' ? 'TILT: CAMERA' : 'TILT: PADDLE';
        if (MOBILE_INPUT.tiltMode === 'camera') {
            MOBILE_INPUT.tiltNeutralGamma = null;
            MOBILE_INPUT.tiltNeutralBeta = null;
        }
        setModeLabel(MOBILE_INPUT.tiltEnabled, MOBILE_INPUT.tiltMode);
    });

    tiltBtn.addEventListener('click', async () => {
        if (!imuSupported) return;
        if (!MOBILE_INPUT.tiltEnabled) {
            try {
                if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
                    const perm = await DeviceOrientationEvent.requestPermission();
                    if (perm !== 'granted') return;
                }
                window.addEventListener('deviceorientation', onTilt, true);
                MOBILE_INPUT.tiltEnabled = true;
                MOBILE_INPUT.tiltNeutralGamma = null;
                MOBILE_INPUT.tiltNeutralBeta = null;
                tiltBtn.textContent = 'TILT: ON';
                tiltBtn.title = 'Tilt the phone to steer. Tap again to recenter or turn tilt off.';
                setModeLabel(true, MOBILE_INPUT.tiltMode);
            } catch (_) {
                MOBILE_INPUT.tiltEnabled = false;
                setModeLabel(false);
            }
            return;
        }
        MOBILE_INPUT.tiltEnabled = false;
        MOBILE_INPUT.tiltNormX = 0;
        MOBILE_INPUT.tiltNormYaw = 0;
        MOBILE_INPUT.tiltNormPitch = 0;
        window.removeEventListener('deviceorientation', onTilt, true);
        tiltBtn.textContent = 'TILT: OFF';
        setModeLabel(false);
    });
}

function applyMobilePaddleControl() {
    if (!MOBILE_INPUT.enabled || !gameActive || gamePaused || paddles.length === 0 || !players[0] || !players[0].alive) return;
    // The fixed circle control is outside the rendered arena. Tilt is optional
    // and calibrated from the phone's neutral angle; touching the circle wins.
    let tx = null;
    let tz = null;
    if (MOBILE_INPUT.stickActive) {
        tx = MOBILE_INPUT.stickAnchorX + MOBILE_INPUT.stickX * PADDLE_BOUND;
        tz = MOBILE_INPUT.stickAnchorZ + MOBILE_INPUT.stickZ * PADDLE_BOUND;
    } else if (MOBILE_INPUT.tiltEnabled && MOBILE_INPUT.tiltMode === 'paddle') {
        tx = MOBILE_INPUT.tiltNormX * PADDLE_BOUND;
        tz = paddles[0].position.z;
    }
    if (tx === null) return;
    tx = Math.max(-PADDLE_BOUND, Math.min(PADDLE_BOUND, tx));
    const p = paddles[0];
    paddleTarget.x = tx;
    paddleTarget.z = Math.max(-PADDLE_BOUND, Math.min(PADDLE_BOUND, tz ?? p.position.z));
    paddleTarget.set = true;
}

function applyMobileCameraControl() {
    if (!MOBILE_INPUT.enabled || !controls || !gameActive || gamePaused) return;
    if (!(MOBILE_INPUT.tiltEnabled && MOBILE_INPUT.tiltMode === 'camera')) return;
    // Subtle gyro orbit so the cube can be inspected without stealing paddle control.
    controls.rotateLeft(MOBILE_INPUT.tiltNormYaw * 0.028);
    controls.rotateUp(MOBILE_INPUT.tiltNormPitch * 0.018);
}

function initReflections() {
    // Dynamic cubemap used as envMap for reflective materials.
    // Not physically perfect, but gives the “objects reflect each other” feel.
    reflectCubeRT = new THREE.WebGLCubeRenderTarget(REFLECTION_RES, {
        format: THREE.RGBAFormat,
        generateMipmaps: true,
        minFilter: THREE.LinearMipmapLinearFilter,
    });
    reflectCubeRT.texture.mapping = THREE.CubeReflectionMapping;
    reflectCubeCam = new THREE.CubeCamera(0.1, 600, reflectCubeRT);
    reflectCubeCam.position.set(0, 0, 0);
    scene.add(reflectCubeCam);
}

function applyReflectionsToMaterial(mat, intensity = 1.0) {
    if (!mat || !reflectCubeRT) return;
    mat.envMap = reflectCubeRT.texture;
    mat.envMapIntensity = intensity;
    mat.needsUpdate = true;
}

// ── Wall-impact ring ──
// Drops a thin reflective ring flush against the wall at the impact point,
// scales it outward and fades it. The ring carries the env-map so each
// bounce literally shows the reflective surface flaring at the contact.
function spawnWallImpact(pos, axis, sign, color) {
    if (!scene) return;
    const ringGeo = new THREE.RingGeometry(0.6, 1.0, 32);
    const ringMat = new THREE.MeshPhysicalMaterial({
        color: color || 0xffffff,
        emissive: color || 0xffffff,
        emissiveIntensity: 0.9,
        metalness: 0.9,
        roughness: 0.05,
        transparent: true,
        opacity: 0.95,
        side: THREE.DoubleSide,
        depthWrite: false,
    });
    applyReflectionsToMaterial(ringMat, 1.6);
    const ring = new THREE.Mesh(ringGeo, ringMat);
    // Park the ring on the wall, biased a hair inward so it doesn't z-fight.
    const bias = 0.05;
    ring.position.copy(pos);
    if (axis === 'x') {
        ring.position.x = sign > 0 ? -WALL_INNER + bias : WALL_INNER - bias;
        ring.rotation.y = Math.PI / 2;
    } else if (axis === 'z') {
        ring.position.z = sign > 0 ? -WALL_INNER + bias : WALL_INNER - bias;
    } else {
        ring.position.y = HALF_H - bias;
        ring.rotation.x = Math.PI / 2;
    }
    scene.add(ring);
    wallImpacts.push({ mesh: ring, mat: ringMat, age: 0 });
}

function updateWallImpacts(dt) {
    for (let i = wallImpacts.length - 1; i >= 0; i--) {
        const w = wallImpacts[i];
        w.age += dt;
        const t = w.age / IMPACT_LIFETIME;
        if (t >= 1) {
            scene.remove(w.mesh);
            w.mesh.geometry.dispose();
            w.mat.dispose();
            wallImpacts.splice(i, 1);
            continue;
        }
        const s = 1 + (IMPACT_GROW - 1) * t;
        w.mesh.scale.set(s, s, s);
        w.mat.opacity = 0.95 * (1 - t);
        w.mat.emissiveIntensity = 0.9 * (1 - t);
    }
}

// Build/rebuild arena for given player count
function buildArena(numPlayers) {
    // Remove old arena objects
    arenaObjects.forEach(obj => scene.remove(obj));
    arenaObjects = [];
    bricks.forEach(b => scene.remove(b));
    bricks = [];
    // Drop any in-flight wall-impact rings — WALL_INNER may shift with player count
    wallImpacts.forEach(w => { scene.remove(w.mesh); w.mesh.geometry.dispose(); w.mat.dispose(); });
    wallImpacts = [];

    setArenaSize(numPlayers);

    // Update camera to keep the whole arena in frame.
    fitCameraToArena();

    // Retune shadow volume for the new arena size
    scene.traverse(obj => {
        if (obj && obj.isDirectionalLight && obj.castShadow && obj.shadow?.camera) {
            const s = Math.max(70, HALF_W + 20);
            obj.shadow.camera.left = -s;
            obj.shadow.camera.right = s;
            obj.shadow.camera.top = s;
            obj.shadow.camera.bottom = -s;
            obj.shadow.camera.updateProjectionMatrix();
        }
    });

    createArenaWalls();
    createFloor();
    createBricks();
}

function createFloor() {
    const geo = new THREE.PlaneGeometry(ARENA_WIDTH - 0.2, ARENA_WIDTH - 0.2);
    // Opaque, semi-reflective floor
    const mat = new THREE.MeshPhysicalMaterial({
        color: CHROME.floor,
        metalness: 0.15,
        roughness: 0.22,
        clearcoat: 1.0,
        clearcoatRoughness: 0.10,
        transparent: false,
        opacity: 1,
        side: THREE.DoubleSide,
    });
    applyReflectionsToMaterial(mat, 1.25);
    const floor = new THREE.Mesh(geo, mat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -HALF_H;
    floor.receiveShadow = true;
    scene.add(floor);
    arenaObjects.push(floor);
}

function createStarfield() {
    const starGeo = new THREE.BufferGeometry();
    const positions = [];
    const colors = [];
    const starColors = STAR_COLORS;

    for (let i = 0; i < 500; i++) {
        positions.push(
            (Math.random() - 0.5) * 300,
            (Math.random() - 0.5) * 300,
            -50 - Math.random() * 100
        );
        const c = starColors[Math.floor(Math.random() * starColors.length)];
        colors.push((c >> 16) & 255, (c >> 8) & 255, c & 255);
    }

    starGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3));
    starGeo.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(colors), 3, true));

    const starMat = new THREE.PointsMaterial({ size: 0.8, vertexColors: true });
    scene.add(new THREE.Points(starGeo, starMat));

    // Glows in background
    const pinkGlow = new THREE.PointLight(CHROME.glowA, 2, 150);
    pinkGlow.position.set(-20, 20, -70);
    scene.add(pinkGlow);

    const purpleGlow = new THREE.PointLight(CHROME.glowB, 2, 150);
    purpleGlow.position.set(30, -10, -70);
    scene.add(purpleGlow);
}

function createArenaWalls() {
    const w = ARENA_WIDTH;
    const h = ARENA_HEIGHT;

    // Cyan wireframe edges (box: w × h × w)
    const boxGeo = new THREE.BoxGeometry(w, h, w);
    const edges = new THREE.EdgesGeometry(boxGeo);
    const edgeMat = new THREE.LineBasicMaterial({ color: COLORS.cyan, linewidth: 2 });
    const wireframe = new THREE.LineSegments(edges, edgeMat);
    scene.add(wireframe);
    arenaObjects.push(wireframe);

    // Glassy wall panels
    const glassMat = new THREE.MeshPhysicalMaterial({
        color: CHROME.wall,
        transparent: true,
        opacity: 0.14,
        roughness: 0.08,
        metalness: 0.2,
        clearcoat: 1.0,
        clearcoatRoughness: 0.08,
        side: THREE.DoubleSide,
    });
    applyReflectionsToMaterial(glassMat, 0.9);

    const wallDefs = [
        { geo: [w, h], pos: [0, 0, -HALF_W], rot: [0, 0, 0] },           // back
        { geo: [w, h], pos: [0, 0, HALF_W], rot: [0, 0, 0] },            // front
        { geo: [w, h], pos: [-HALF_W, 0, 0], rot: [0, Math.PI / 2, 0] }, // left
        { geo: [w, h], pos: [HALF_W, 0, 0], rot: [0, Math.PI / 2, 0] },  // right
        { geo: [w, w], pos: [0, HALF_H, 0], rot: [Math.PI / 2, 0, 0] }   // ceiling
    ];

    wallDefs.forEach(wd => {
        const geo = new THREE.PlaneGeometry(wd.geo[0], wd.geo[1]);
        const wall = new THREE.Mesh(geo, glassMat.clone());
        wall.position.set(...wd.pos);
        wall.rotation.set(...wd.rot);
        wall.receiveShadow = true;
        scene.add(wall);
        arenaObjects.push(wall);
    });
}

// The brick grid geometry, in one place.
//
// createBricks() builds the stack and serveBall() has to place a ball just
// under it. Those were two separate copies of the same arithmetic, which is a
// standing invitation for them to disagree: change the brick height in one and
// balls get served inside the bricks. One function, one answer.
function brickMetrics() {
    const gap = 0.15;
    const brickH = 1.75;                              // thicker: was 1.0
    const brickW = PHI * 3;                           // ≈ 4.854
    const brickD = brickW;
    const gridSpacing = brickW + gap;
    const layerStride = brickH + gap;
    // Room between the ceiling and the top layer. At the old phi^3 a ball that
    // got above the stack was immediately pinched back into it; with this gap it
    // can run along the ceiling, deflect off it repeatedly, and come back down
    // only once it finds a lane with no bricks left in it.
    const ceilingGap = PHI * PHI * PHI * 1.75;        // ≈ 7.41
    const topLayerY = HALF_H - ceilingGap - brickH / 2;
    const numAcross = Math.max(1, Math.floor(ARENA_WIDTH / gridSpacing));
    const offset = (numAcross - 1) * gridSpacing / 2;
    return { gap, brickH, brickW, brickD, gridSpacing, layerStride, ceilingGap, topLayerY, numAcross, offset };
}

function createBricks() {
    const colors = [BRICK_COLORS.red, BRICK_COLORS.orange, BRICK_COLORS.yellow, BRICK_COLORS.green];

    const { brickH, brickW, brickD, gridSpacing, layerStride, topLayerY, numAcross, offset } = brickMetrics();

    for (let layer = 0; layer < 4; layer++) {
        const yPos = topLayerY - layer * layerStride;
        for (let row = 0; row < numAcross; row++) {
            for (let col = 0; col < numAcross; col++) {
                const geo = new THREE.BoxGeometry(brickW, brickH, brickD);
                const mat = new THREE.MeshPhysicalMaterial({
                    color: colors[layer],
                    transparent: true,
                    opacity: 0.7,
                    roughness: 0.05,
                    metalness: 0.35,             // bumped — visibly mirror-y bricks
                    clearcoat: 1.0,
                    clearcoatRoughness: 0.05
                });
                applyReflectionsToMaterial(mat, 1.35);
                const brick = new THREE.Mesh(geo, mat);
                brick.castShadow = true;
                brick.receiveShadow = true;
                brick.position.set(
                    col * gridSpacing - offset,
                    yPos,
                    row * gridSpacing - offset
                );
                brick.health = 1;
                brick.layer = layer; // track which layer for speed boost
                scene.add(brick);
                bricks.push(brick);
            }
        }
    }
}

function setupPlayers() {
    // Clean up old objects
    balls.forEach(b => {
        scene.remove(b);
        if (b.groundMarker) scene.remove(b.groundMarker);
        if (b.wallGlow) scene.remove(b.wallGlow);
    });
    paddles.forEach(p => scene.remove(p));
    balls = []; paddles = []; players = [];

    const isMulti = gameMode.startsWith('multi');
    const numPlayers = isMulti ? parseInt(gameMode.slice(5)) : 1;
    const ballsPerPlayer = isMulti ? fib1to4(numPlayers) : 1;
    const numBalls = isMulti ? (numPlayers * ballsPerPlayer) : 1; // solo = 1 ball at a time
    const baseSpeed = isMulti ? SPEED_MULTI : (gameMode === 'easy' ? SPEED_EASY : SPEED_HARD);
    // Lives scaling: 1p=lives_solo, 2p=4, 3p=3, 4p=2 (multi = max(2, 6-numPlayers))
    // Solo lives is yielded from the manifold (params.lives_solo).
    const livesSolo = (window.__BB_MANIFOLD__?.params?.lives_solo) ?? 5;
    const lives = isMulti ? Math.max(2, 6 - numPlayers) : livesSolo;

    // Create players
    for (let i = 0; i < numPlayers; i++) {
        players.push({ id: i, score: 0, alive: true, color: PLAYER_COLORS[i], lives });
    }

    // Paddle size scales down with more players
    // 1p: 4.5, 2p: 3.8, 3p: 3.2, 4p: 2.8
    const basePaddleRadius = PADDLE_RADIUS - (numPlayers - 1) * 0.6;

    // Create paddles
    const startPositions = [
        [0, 0], [-10, -10], [10, 10], [-10, 10]
    ];
    for (let i = 0; i < numPlayers; i++) {
        // Square paddle. A disc gives no flat edge to aim along and its corners
        // are wherever the player imagines them; a square reads its own hit area
        // honestly, and the collision below matches the shape you can see.
        // paddleRadius stays the name for the HALF EXTENT, because the AI, the
        // penalty and the paddle separation code all key off it.
        const side = basePaddleRadius * 2;
        const geo = new THREE.BoxGeometry(side, PADDLE_THICKNESS, side);
        const mat = new THREE.MeshPhysicalMaterial({
            color: PLAYER_COLORS[i],
            metalness: 0.35,
            roughness: 0.22,
            clearcoat: 1.0,
            clearcoatRoughness: 0.12,
        });
        applyReflectionsToMaterial(mat, 1.1);
        const p = new THREE.Mesh(geo, mat);
        p.castShadow = true;
        p.receiveShadow = true;

        // Lift the paddle a clean 1/PHI off the floor — wide enough that the
        // directional light throws a definite shadow puddle directly under it,
        // which doubles as the player's spatial-orientation cue on the floor.
        p.position.set(startPositions[i][0], -HALF_H + (PADDLE_THICKNESS * 0.5) + (1 / PHI), startPositions[i][1]);
        p.playerId = i;
        p.paddleRadius = basePaddleRadius;
        p.baseRadius = basePaddleRadius;
        p.userData.motionVelocity = new THREE.Vector3();
        p.userData.aiTarget = null;
        p.ceilingPenaltyApplied = false;
        scene.add(p);
        paddles.push(p);
    }

    // Create balls
    if (isMulti) {
        for (let ownerIdx = 0; ownerIdx < numPlayers; ownerIdx++) {
            for (let k = 0; k < ballsPerPlayer; k++) {
                spawnBall(ownerIdx, baseSpeed, true);
            }
        }
    } else {
        for (let i = 0; i < numBalls; i++) {
            spawnBall(i % numPlayers, baseSpeed, false);
        }
    }
}

// A soft round glow, as a texture.
//
// A SpriteMaterial with no map draws a solid rectangle, which is why the first
// version of this put a square behind the ball. The falloff has to live in the
// image: a radial gradient from opaque centre to fully transparent edge, so what
// reaches the screen is light rather than a card.
//
// Built once and shared. Every ball points at the same texture, so this costs
// one small canvas for the whole game.
let _glowTexture = null;
function getGlowTexture() {
    if (_glowTexture) return _glowTexture;
    const size = 128;
    const cv = document.createElement('canvas');
    cv.width = cv.height = size;
    const ctx = cv.getContext('2d');
    const half = size / 2;
    const g = ctx.createRadialGradient(half, half, 0, half, half, half);
    // Weighted toward the centre so the edge is genuinely gone by the rim and
    // there is no visible boundary where the sprite stops.
    g.addColorStop(0.00, 'rgba(255,255,255,1)');
    g.addColorStop(0.25, 'rgba(255,255,255,0.55)');
    g.addColorStop(0.55, 'rgba(255,255,255,0.16)');
    g.addColorStop(1.00, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    _glowTexture = new THREE.CanvasTexture(cv);
    return _glowTexture;
}

function spawnBall(ownerIdx, baseSpeed, isMulti) {
    // In multiplayer: ball starts neutral (not scored) but is *liable* to an owner.
    const color = isMulti ? 0xcccccc : 0xcccccc;
    const geo = new THREE.SphereGeometry(BALL_RADIUS, 32, 32);
    const mat = new THREE.MeshPhysicalMaterial({
        color,
        metalness: 0.85,
        roughness: 0.16,
        clearcoat: 1.0,
        clearcoatRoughness: 0.10,
    });
    applyReflectionsToMaterial(mat, 1.25);
    if (isMulti) { mat.emissive = new THREE.Color(0x000000); mat.emissiveIntensity = 0.0; }
    const b = new THREE.Mesh(geo, mat);
    b.castShadow = true;
    b.receiveShadow = true;

    // A marker on the floor directly under the ball.
    //
    // The real directional light already casts a shadow, but in a 3D arena that
    // shadow is not reliably where the ball is: it depends on the light angle,
    // it lands on bricks as often as the floor, and it disappears entirely when
    // the ball is above the stack. This is not lighting, it is an instrument.
    // It sits exactly under the ball in x and z, so depth becomes readable and
    // you can tell where a falling ball is going to arrive.
    const shGeo = new THREE.CircleGeometry(BALL_RADIUS * 1.6, 28);
    shGeo.rotateX(-Math.PI / 2);
    const shMat = new THREE.MeshBasicMaterial({
        // A dark shadow disappears against this dark floor. A restrained
        // player-tinted marker keeps the projected landing point visible.
        color: isMulti ? PLAYER_COLORS[ownerIdx] : CHROME.cyan,
        transparent: true, opacity: 0.58,
        depthWrite: false,
    });
    const shadow = new THREE.Mesh(shGeo, shMat);
    shadow.renderOrder = 2;
    scene.add(shadow);
    b.groundMarker = shadow;

    // A soft reflection that brightens as the ball nears a wall, giving a
    // moment's warning before the bounce. Kept as an additive sprite so it reads
    // as light on the surface rather than as an object stuck to it.
    const glowMat = new THREE.SpriteMaterial({
        map: getGlowTexture(),
        color: 0x88ccff, transparent: true, opacity: 0,
        blending: THREE.AdditiveBlending, depthWrite: false,
    });
    const glow = new THREE.Sprite(glowMat);
    glow.scale.set(BALL_RADIUS * 5, BALL_RADIUS * 5, 1);
    scene.add(glow);
    b.wallGlow = glow;

    const angle = Math.random() * Math.PI * 2;
    const vx = Math.sin(angle) * baseSpeed * 0.6;
    const vz = Math.cos(angle) * baseSpeed * 0.4;
    b.velocity = new THREE.Vector3(vx, baseSpeed, vz);

    // Serve point: always random X/Z just under the bottom brick layer.
    const { brickH, layerStride, topLayerY, offset } = brickMetrics();
    const bottomLayerY = topLayerY - 3 * layerStride;
    const serveY = bottomLayerY - (brickH * 0.5 + BALL_RADIUS + 0.25);
    const randX = (Math.random() * 2 - 1) * Math.max(1, offset);
    const randZ = (Math.random() * 2 - 1) * Math.max(1, offset);
    b.position.set(randX, serveY, randZ);

    // belongsTo: visual/scoring "current color" owner; -1 means neutral/unclaimed
    b.belongsTo = isMulti ? -1 : -1;
    // liabilityOwner: who loses a life if THIS ball falls through
    b.liabilityOwner = isMulti ? ownerIdx : -1;
    // lastTouchedBy: who gets points for bricks hit (only when >= 0)
    b.lastTouchedBy = isMulti ? -1 : ownerIdx;
    b.owner = ownerIdx;          // kept for AI compatibility
    b.alive = true;
    b.baseSpeed = baseSpeed;
    b.spawnBaseSpeed = baseSpeed; // baseline for non-multiplicative layer boosts
    b.turbulence = 0;
    b.finalLayerSpeedApplied = false;
    b.ceilingPenaltyApplied = false;
    // Scoped to this ball's life on purpose. Losing the ball clears it, so the
    // paddle comes back to full size and shrinks again only when a new ball
    // fights its way up to red.
    b.redPenaltyApplied = false;
    b.spin = new THREE.Vector3(0, 0, 0); // angular velocity (spin axis × magnitude)
    scene.add(b);
    balls.push(b);
    return b;
}

// Where the player wants paddle 0 to be. The paddle moves TOWARD this each
// frame rather than being teleported onto it.
//
// The old code set the position directly from the mouse every mousemove, which
// has three problems: the paddle jitters with the pointer instead of gliding,
// a fast flick teleports it straight through a ball it should have hit, and
// there is no way to make a small correction because the smallest input is one
// pixel of raw pointer movement. Steering a target and chasing it fixes all
// three and costs one lerp.
let paddleTarget = { x: 0, z: 0, set: false };

// Keyboard is a first class control here, not a fallback. A mouse is better for
// crossing the arena; keys are better for the small adjustments that actually
// save a ball, and some people simply prefer them.
const keyHeld = Object.create(null);

function onMouseMove(e) {
    if (!gameActive || paddles.length === 0 || window.__BB_CAMERA_MODE) return;
    if (e.buttons === 2 || e.buttons === 4) return; // camera controls

    const canvas = renderer && renderer.domElement;
    if (!canvas) return;
    if (e.target && e.target !== canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) return;
    const mouse = new THREE.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1
    );
    raycaster.setFromCamera(mouse, camera);
    const intersection = new THREE.Vector3();
    raycaster.ray.intersectPlane(floorPlane, intersection);
    if (!intersection) return;

    // The pointer only steers while its floor projection is inside the arena.
    // Outside that footprint it stays a normal cursor for the on-screen controls.
    const floorEdge = HALF_W - 0.5;
    if (Math.abs(intersection.x) > floorEdge || Math.abs(intersection.z) > floorEdge) return;

    const p = paddles[0];
    if (!p || !players[0].alive) return;

    paddleTarget.x = Math.max(-PADDLE_BOUND, Math.min(PADDLE_BOUND, intersection.x));
    paddleTarget.z = Math.max(-PADDLE_BOUND, Math.min(PADDLE_BOUND, intersection.z));
    paddleTarget.set = true;
}

// Move paddle 0 toward its target, and let the keys push that target around.
//
// Key movement is CAMERA RELATIVE. The arena can be orbited, and with world
// axes a player who has swung the camera around finds that "left" now moves the
// paddle right, which feels broken even though it is technically consistent.
// Projecting the camera's own right and forward onto the floor keeps "left"
// meaning left from wherever you happen to be looking.
function drivePaddleToward(idx, targetX, targetZ, dt, maxSpeed = PADDLE_MAX_SPEED) {
    const p = paddles[idx];
    if (!p) return;

    const frameDt = Math.min(0.05, Math.max(0, dt || 1 / 60));
    targetX = Math.max(-PADDLE_BOUND, Math.min(PADDLE_BOUND, targetX));
    targetZ = Math.max(-PADDLE_BOUND, Math.min(PADDLE_BOUND, targetZ));
    const velocity = p.userData.motionVelocity || (p.userData.motionVelocity = new THREE.Vector3());
    const dx = targetX - p.position.x;
    const dz = targetZ - p.position.z;
    const distance = Math.hypot(dx, dz);
    const desiredSpeed = Math.min(maxSpeed, distance * PADDLE_STEERING_GAIN);
    const desiredX = distance > 0.001 ? (dx / distance) * desiredSpeed : 0;
    const desiredZ = distance > 0.001 ? (dz / distance) * desiredSpeed : 0;

    // Accelerate toward the requested direction instead of teleporting or
    // easing by a frame-dependent fraction. Collision impulses stay in this
    // velocity, so changing the target is the player's counter-move.
    let dvx = desiredX - velocity.x;
    let dvz = desiredZ - velocity.z;
    const deltaSpeed = Math.hypot(dvx, dvz);
    const maxDelta = PADDLE_ACCELERATION * frameDt;
    if (deltaSpeed > maxDelta && deltaSpeed > 0) {
        const scale = maxDelta / deltaSpeed;
        dvx *= scale;
        dvz *= scale;
    }
    velocity.x += dvx;
    velocity.z += dvz;

    const nextX = p.position.x + velocity.x * frameDt;
    const nextZ = p.position.z + velocity.z * frameDt;
    const clampedX = Math.max(-PADDLE_BOUND, Math.min(PADDLE_BOUND, nextX));
    const clampedZ = Math.max(-PADDLE_BOUND, Math.min(PADDLE_BOUND, nextZ));
    if (clampedX !== nextX) velocity.x = 0;
    if (clampedZ !== nextZ) velocity.z = 0;
    movePaddleTo(idx, clampedX, clampedZ);
}

function updateLocalPaddle(dt = 1 / 60) {
    const p = paddles[0];
    if (!p || !players[0] || !players[0].alive) return;

    if (!paddleTarget.set) {
        paddleTarget.x = p.position.x;
        paddleTarget.z = p.position.z;
        paddleTarget.set = true;
    }

    const left  = keyHeld.ArrowLeft  || keyHeld.KeyA;
    const right = keyHeld.ArrowRight || keyHeld.KeyD;
    const up    = keyHeld.ArrowUp    || keyHeld.KeyW;
    const down  = keyHeld.ArrowDown  || keyHeld.KeyS;

    if (left || right || up || down) {
        const step = PADDLE_KEY_SPEED * Math.min(0.05, dt || 1 / 60) * 60;
        const camRight = new THREE.Vector3();
        camera.getWorldDirection(camRight);
        camRight.y = 0;
        camRight.normalize();
        const forward = camRight.clone();
        // cross(forward, up) is screen-right for this camera. Verified against the
        // real orientation rather than guessed: the camera sits on +z looking at
        // the origin, so forward is (0,0,-1) and forward x up is (1,0,0) = +x.
        camRight.cross(new THREE.Vector3(0, 1, 0)).normalize();

        if (right) { paddleTarget.x += camRight.x * step; paddleTarget.z += camRight.z * step; }
        if (left)  { paddleTarget.x -= camRight.x * step; paddleTarget.z -= camRight.z * step; }
        if (up)    { paddleTarget.x += forward.x * step;  paddleTarget.z += forward.z * step; }
        if (down)  { paddleTarget.x -= forward.x * step;  paddleTarget.z -= forward.z * step; }

        paddleTarget.x = Math.max(-PADDLE_BOUND, Math.min(PADDLE_BOUND, paddleTarget.x));
        paddleTarget.z = Math.max(-PADDLE_BOUND, Math.min(PADDLE_BOUND, paddleTarget.z));
    }

    drivePaddleToward(0, paddleTarget.x, paddleTarget.z, dt);
}

function onWindowResize() {
    const w = window.innerWidth;
    const reserved = MOBILE_INPUT.enabled && document.getElementById('bb-mobile-controls')
        ? MOBILE_INPUT.controlTrayHeight : 0;
    const h = Math.max(180, window.innerHeight - reserved);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
    fitCameraToArena();
}

function startGame(mode) {
    gameMode = mode;
    gameActive = true;
    gamePaused = false;

    const isMulti = mode.startsWith('multi');
    const numPlayers = isMulti ? parseInt(mode.slice(5)) : 1;

    // Rebuild arena for player count (resizes walls, floor, bricks)
    buildArena(numPlayers);

    setupPlayers();

    document.getElementById('menu').classList.add('hidden');
    document.getElementById('hud').style.display = 'block';
    updateHUD();
}

// --- AI for multiplayer paddles — each is an independent rival ---
function updateAIPaddles(dt = 1 / 60) {
    for (let i = 1; i < paddles.length; i++) {
        if (!players[i].alive) continue;
        const p = paddles[i];
        let targetX, targetZ;
        let aimBall = null;

        // AI aims for a catch height near the paddle's top surface (with a little slack)
        const thicknessY = PADDLE_THICKNESS * ((p.scale && typeof p.scale.y === 'number') ? p.scale.y : 1);
        const catchY = p.position.y + thicknessY * 0.5 + BALL_RADIUS * 0.8;

        // Priority 1: Save MY liability ball (the one that will cost me a life) if it's falling
        const myBall = balls.find(b => b.alive && b.liabilityOwner === i && b.velocity.y < 0);
        if (myBall) {
            const guess = guessBallIntercept(myBall, catchY);
            targetX = guess.x;
            targetZ = guess.z;
            aimBall = myBall;

            // But if another ball I don't own is closer and I can steal it, go for that
            const myDist = Math.sqrt(
                Math.pow(targetX - p.position.x, 2) + Math.pow(targetZ - p.position.z, 2)
            );

            // Priority 2: Steal someone else's falling ball if it's closer
            let stealBall = null, stealDist = myDist;
            balls.forEach(b => {
                if (!b.alive || b.liabilityOwner === i || b.velocity.y >= 0) return;
                const estimate = guessBallIntercept(b, catchY);
                const sx = estimate.x;
                const sz = estimate.z;
                const sd = Math.hypot(sx - p.position.x, sz - p.position.z);
                if (sd < stealDist * 0.7) { // only steal if significantly closer
                    stealBall = b; stealDist = sd;
                    targetX = sx; targetZ = sz;
                    aimBall = b;
                }
            });
        } else {
            // No own ball falling — look for any ball to intercept or block an opponent

            // Priority 3: Intercept any falling ball I can reach
            let bestBall = null, bestScore = Infinity;
            balls.forEach(b => {
                if (!b.alive || b.velocity.y >= 0) return;
                const guess = guessBallIntercept(b, catchY);
                const distance = Math.hypot(guess.x - p.position.x, guess.z - p.position.z);
                const priority = distance + guess.height * 0.18 + Math.random() * 2.5;
                if (priority < bestScore) {
                    bestScore = priority; bestBall = b;
                    targetX = guess.x; targetZ = guess.z;
                    aimBall = b;
                }
            });

            if (!bestBall) {
                // Priority 4: Block a rival — pick the leading opponent
                let rival = null, rivalScore = -1;
                players.forEach((pl, j) => {
                    if (j === i || !pl.alive) return;
                    if (pl.score > rivalScore) { rivalScore = pl.score; rival = pl; }
                });

                if (rival) {
                    const rivalIdx = rival.id;
                    const rivalPaddle = paddles[rivalIdx];
                    // Find rival's ball
                    const rivalBall = balls.find(b => b.alive && b.liabilityOwner === rivalIdx && b.velocity.y < 0);
                    if (rivalBall) {
                        // Guess a blocking lane between the rival and the ball.
                        const guess = guessBallIntercept(rivalBall, catchY);
                        targetX = (rivalPaddle.position.x + guess.x) / 2;
                        targetZ = (rivalPaddle.position.z + guess.z) / 2;
                        aimBall = rivalBall;
                    } else {
                        // Rival has no falling ball — roam independently
                        // Each AI drifts to a different quadrant based on their ID
                        const angle = (i / paddles.length) * Math.PI * 2 + performance.now() * 0.0003;
                        targetX = Math.cos(angle) * 8;
                        targetZ = Math.sin(angle) * 8;
                    }
                } else {
                    targetX = 0; targetZ = 0;
                }
            }
        }

        // Imperfect aim: more energy/turbulence => harder to predict
        if (aimBall) {
            const turb = aimBall.turbulence || 0;
            const spd = aimBall.baseSpeed || SPEED_EASY;
            const err = AI_PADDLE_AIM_ERROR + turb * 14 + Math.max(0, spd - MIN_BALL_SPEED) * 3.2;
            targetX += (Math.random() - 0.5) * err;
            targetZ += (Math.random() - 0.5) * err;
        }

        // Bots track a recent prediction rather than snapping to every new
        // reading. That small reaction delay, combined with a lower speed cap,
        // makes their catches contestable while leaving human steering quick.
        if (!p.userData.aiTarget) {
            p.userData.aiTarget = new THREE.Vector3(p.position.x, 0, p.position.z);
        }
        const response = 1 - Math.exp(-AI_PADDLE_RESPONSE * Math.min(0.05, dt || 1 / 60));
        p.userData.aiTarget.x += (targetX - p.userData.aiTarget.x) * response;
        p.userData.aiTarget.z += (targetZ - p.userData.aiTarget.z) * response;

        const fastestBall = balls.reduce((speed, ball) =>
            ball.alive ? Math.max(speed, ball.velocity.length()) : speed, 0);
        let maxSpeed = Math.max(10, fastestBall * 60 * AI_PADDLE_SPEED_RATIO);
        maxSpeed = Math.min(maxSpeed, 30);
        const activeBalls = balls.filter(b => b.alive);
        if (activeBalls.length === 0) maxSpeed = 10;
        drivePaddleToward(i, p.userData.aiTarget.x, p.userData.aiTarget.z, dt, maxSpeed);
    }
}

// Move a paddle to target position (no collision check — that happens in separation pass)
function movePaddleTo(idx, tx, tz) {
    const p = paddles[idx];
    const prevX = p.position.x;
    p.position.x = Math.max(-PADDLE_BOUND, Math.min(PADDLE_BOUND, tx));
    p.position.z = Math.max(-PADDLE_BOUND, Math.min(PADDLE_BOUND, tz));

    // Slot-0 = local player. Emit a throttled `input` envelope to the
    // multi-paddle GameKernel (paddle: -1..1 = angular intent proxy).
    // The kernel runs its own authoritative sim in parallel; this is purely
    // an audit/validation feed and does not influence local rendering.
    if (idx === 0 && _bbKernelActive && _bbKernelClient) {
        const dx = p.position.x - prevX;
        const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        if (!_bbLastInputAt || now - _bbLastInputAt >= 100) {
            _bbLastInputAt = now;
            const dir = dx > 0.01 ? 1 : (dx < -0.01 ? -1 : 0);
            try { _bbKernelClient.send('input', { paddle: dir }); }
            catch (_) { /* never crash render loop */ }
        }
    }
}
let _bbLastInputAt = 0;

// Physics-based paddle separation — equal and opposite nudge
// Runs after ALL paddles have moved. Resolves overlaps with equal push on both.
// Keep each ball's floor marker and wall glow in step with it.
//
// Both are readability aids rather than physics: the marker says where the ball
// is horizontally so height is legible, and the glow warns that a wall is about
// to be hit. Neither influences the simulation.
function updateBallMarkers() {
    const floorY = -HALF_H + 0.06;
    for (const b of balls) {
        if (!b.alive) {
            if (b.groundMarker) b.groundMarker.visible = false;
            if (b.wallGlow) b.wallGlow.visible = false;
            continue;
        }

        if (b.groundMarker) {
            b.groundMarker.visible = true;
            b.groundMarker.position.set(b.position.x, floorY, b.position.z);
            const markerColor = (typeof b.belongsTo === 'number' && b.belongsTo >= 0)
                ? PLAYER_COLORS[b.belongsTo]
                : CHROME.cyan;
            if (b.groundMarker.material.color.getHex() !== markerColor) {
                b.groundMarker.material.color.setHex(markerColor);
            }
            // Higher ball, larger and fainter marker. That is how a real shadow
            // behaves, and it is also the cue that carries the height.
            const height = Math.max(0, b.position.y - floorY);
            const t = Math.min(1, height / Math.max(1, HALF_H * 2));
            const scale = 1 + t * 0.9;
            b.groundMarker.scale.set(scale, scale, scale);
            b.groundMarker.material.opacity = 0.58 * (1 - t * 0.42);
        }

        if (b.wallGlow) {
            // Nearest wall in x or z, and how close as a 0..1 ramp.
            const dx = WALL_INNER - Math.abs(b.position.x);
            const dz = WALL_INNER - Math.abs(b.position.z);
            const near = Math.min(dx, dz);
            const range = BALL_RADIUS * 9;
            if (near > range) {
                b.wallGlow.visible = false;
            } else {
                b.wallGlow.visible = true;
                const strength = 1 - Math.max(0, near) / range;
                b.wallGlow.material.opacity = 0.38 * strength * strength;
                // Sit the glow ON the wall the ball is closest to.
                if (dx <= dz) {
                    const sx = b.position.x >= 0 ? WALL_INNER : -WALL_INNER;
                    b.wallGlow.position.set(sx, b.position.y, b.position.z);
                } else {
                    const sz = b.position.z >= 0 ? WALL_INNER : -WALL_INNER;
                    b.wallGlow.position.set(b.position.x, b.position.y, sz);
                }
            }
        }
    }
}

function resolvePaddleCollisions() {
    // Soft phase gives the “nudge” feel; hard phase guarantees no overlap.
    const softIterations = 8;
    const hardIterations = 4;
    const softPushCap = 0.22; // max nudge per paddle per pair per pass

    const separate = (a, b, minDist, pushCap) => {
        const dx = a.position.x - b.position.x;
        const dz = a.position.z - b.position.z;
        const dist = Math.sqrt(dx * dx + dz * dz);
        if (dist >= minDist) return;

        let nx, nz;
        if (dist < 0.001) {
            const angle = ((a.playerId + 1) * 2.399963229728653) % (Math.PI * 2);
            nx = Math.cos(angle);
            nz = Math.sin(angle);
        } else {
            nx = dx / dist;
            nz = dz / dist;
        }

        const overlap = minDist - dist;
        // Treat paddles as equal-mass air-hockey strikers. Only an approaching
        // pair gets an impulse; its size follows their relative impact speed.
        // The steering controller remains active next frame, so players can
        // counter the shove by aiming away or pushing back into it.
        const velocityA = a.userData.motionVelocity || (a.userData.motionVelocity = new THREE.Vector3());
        const velocityB = b.userData.motionVelocity || (b.userData.motionVelocity = new THREE.Vector3());
        const closingSpeed = (velocityA.x - velocityB.x) * nx + (velocityA.z - velocityB.z) * nz;
        if (closingSpeed < 0) {
            const impulse = -(1 + PADDLE_COLLISION_RESTITUTION) * closingSpeed * 0.5;
            velocityA.x += nx * impulse;
            velocityA.z += nz * impulse;
            velocityB.x -= nx * impulse;
            velocityB.z -= nz * impulse;
        }

        let push = overlap / 2;
        if (typeof pushCap === 'number') push = Math.min(push, pushCap);

        a.position.x += nx * push;
        a.position.z += nz * push;
        b.position.x -= nx * push;
        b.position.z -= nz * push;

        a.position.x = Math.max(-PADDLE_BOUND, Math.min(PADDLE_BOUND, a.position.x));
        a.position.z = Math.max(-PADDLE_BOUND, Math.min(PADDLE_BOUND, a.position.z));
        b.position.x = Math.max(-PADDLE_BOUND, Math.min(PADDLE_BOUND, b.position.x));
        b.position.z = Math.max(-PADDLE_BOUND, Math.min(PADDLE_BOUND, b.position.z));
    };

    for (let iter = 0; iter < softIterations; iter++) {
        for (let i = 0; i < paddles.length; i++) {
            if (!players[i].alive) continue;
            for (let j = i + 1; j < paddles.length; j++) {
                if (!players[j].alive) continue;

                const a = paddles[i];
                const b = paddles[j];
                const minDist = a.paddleRadius + b.paddleRadius + 0.3;
                separate(a, b, minDist, softPushCap);
            }
        }
    }

    // Hard enforcement: remove any remaining overlap (rare, but can happen with many paddles).
    for (let iter = 0; iter < hardIterations; iter++) {
        for (let i = 0; i < paddles.length; i++) {
            if (!players[i].alive) continue;
            for (let j = i + 1; j < paddles.length; j++) {
                if (!players[j].alive) continue;

                const a = paddles[i];
                const b = paddles[j];
                const minDist = a.paddleRadius + b.paddleRadius + 0.3;
                separate(a, b, minDist, null);
            }
        }
    }
}

function animate() {
    requestAnimationFrame(animate);
    controls.update();

    // Update reflection cubemap intermittently (expensive: 6 renders)
    __reflectFrame++;
    if (reflectCubeCam && renderer && scene && gameActive && !gamePaused && (__reflectFrame % REFLECTION_UPDATE_EVERY === 0)) {
        reflectCubeCam.position.set(0, 0, 0);
        reflectCubeCam.update(renderer, scene);
    }

    if (!gameActive || gamePaused) {
        renderer.render(scene, camera);
        return;
    }

    // Frame dt (cap to 1/30 s so a hitch doesn't snap-fade every impact ring at once)
    const _now = performance.now();
    const _dt = Math.min(0.033, ((_now - (animate._lastT || _now)) / 1000) || 0.016);
    animate._lastT = _now;
    updateWallImpacts(_dt);

    const isMulti = gameMode.startsWith('multi');

    applyMobilePaddleControl();
    applyMobileCameraControl();

    if (isMulti) updateAIPaddles(_dt);

    // Resolve paddle overlaps — equal and opposite nudge, every frame
    updateLocalPaddle(_dt);
    resolvePaddleCollisions();

    // Brick half-dimensions for the sphere-AABB test, taken from the SAME source
    // the bricks are built from. These were hardcoded, and the half height of
    // 0.5 was simply the old brick height divided by two. Making bricks thicker
    // without this would have left the ball passing through the top and bottom
    // of every brick, because the collision box would still have been the old
    // size while the visible brick had grown.
    const _bm = brickMetrics();
    const brickHW = _bm.brickW / 2;
    const brickHH = _bm.brickH / 2;
    const brickHD = _bm.brickD / 2;

    // Top 2 layers Y range (for hard mode speed boost)
    const topLayerY = _bm.topLayerY;
    const layer2Y = topLayerY - _bm.layerStride;

    // Update each ball
    balls.forEach(b => {
        if (!b.alive) return;

        // Free-flight energy bleed (walls/ceiling restore energy)
        b.baseSpeed *= FREE_FLIGHT_DRAG;
        if (b.baseSpeed < MIN_BALL_SPEED) b.baseSpeed = MIN_BALL_SPEED;

        // Magnus effect: spin curves the ball's trajectory
        // Force = spin × velocity (cross product)
        if (b.spin && b.spin.lengthSq() > 0.0001) {
            const magnus = new THREE.Vector3().crossVectors(b.spin, b.velocity);
            magnus.multiplyScalar(MAGNUS_STRENGTH);
            b.velocity.add(magnus);

            // Spin decays over time (air friction)
            b.spin.multiplyScalar(SPIN_DECAY);

            // Visual: rotate ball mesh based on spin
            b.rotation.x += b.spin.x * 0.1;
            b.rotation.y += b.spin.y * 0.1;
            b.rotation.z += b.spin.z * 0.1;
        }

        // Gravity adds a visible arc
        b.velocity.y -= GRAVITY;

        // ...but never so much arc that a rising ball falls short of the ceiling
        // with nothing above it. Applied every frame while ascending, so drag,
        // turbulence and a glancing wall cannot quietly bleed the climb away.
        ensureCeilingReach(b);

        // Turbulence adds small unpredictable curving so trajectories aren't precomputable
        if (b.turbulence && b.turbulence > 0.00001) {
            b.velocity.x += (Math.random() - 0.5) * b.turbulence;
            b.velocity.z += (Math.random() - 0.5) * b.turbulence;
            b.velocity.y += (Math.random() - 0.5) * (b.turbulence * 0.22);
            b.turbulence *= TURBULENCE_DECAY;
        }

        // Clamp to the current energy (baseSpeed)
        clampBallEnergyAndSpeed(b);

        b.position.add(b.velocity);

        // Tint impact rings with the last-touching player's color so each
        // bounce visibly belongs to whoever last hit the ball.
        const owner = paddles[b.lastTouchedBy];
        const impactColor = owner ? owner.material.color.getHex() : 0xffffff;

        // Side wall bounces — reflect + impart spin from tangential velocity
        let wallHit = false;
        let ceilingHit = false;
        if (b.position.x > WALL_INNER) {
            b.position.x = WALL_INNER; b.velocity.x *= -1;
            // Wall normal is (-1,0,0), tangential is Y and Z
            b.spin.y += b.velocity.z * SPIN_TRANSFER;
            b.spin.z -= b.velocity.y * SPIN_TRANSFER;
            spawnWallImpact(b.position, 'x', -1, impactColor);
            wallHit = true;
        }
        if (b.position.x < -WALL_INNER) {
            b.position.x = -WALL_INNER; b.velocity.x *= -1;
            b.spin.y -= b.velocity.z * SPIN_TRANSFER;
            b.spin.z += b.velocity.y * SPIN_TRANSFER;
            spawnWallImpact(b.position, 'x', 1, impactColor);
            wallHit = true;
        }
        if (b.position.z > WALL_INNER) {
            b.position.z = WALL_INNER; b.velocity.z *= -1;
            b.spin.y -= b.velocity.x * SPIN_TRANSFER;
            b.spin.x += b.velocity.y * SPIN_TRANSFER;
            spawnWallImpact(b.position, 'z', -1, impactColor);
            wallHit = true;
        }
        if (b.position.z < -WALL_INNER) {
            b.position.z = -WALL_INNER; b.velocity.z *= -1;
            b.spin.y += b.velocity.x * SPIN_TRANSFER;
            b.spin.x -= b.velocity.y * SPIN_TRANSFER;
            spawnWallImpact(b.position, 'z', 1, impactColor);
            wallHit = true;
        }

        // Ceiling — reverses Y to downward, imparts spin from tangential
        if (b.position.y > HALF_H - 1) {
            b.position.y = HALF_H - 1;
            b.velocity.y = -Math.abs(b.velocity.y);
            // Ceiling normal is (0,-1,0), tangential is X and Z
            b.spin.x += b.velocity.z * SPIN_TRANSFER;
            b.spin.z -= b.velocity.x * SPIN_TRANSFER;
            spawnWallImpact(b.position, 'y', -1, impactColor);
            ceilingHit = true;

            // Ceiling restores energy so balls keep reaching bricks
            b.baseSpeed = Math.min(MAX_BALL_SPEED, b.baseSpeed * CEILING_BOOST + CEILING_BOOST_ADD);
            b.turbulence = Math.min(TURBULENCE_MAX, (b.turbulence || 0) + TURBULENCE_WALL_ADD);
            nudgeVelocity(b, WALL_DEFLECT);

            // The paddle penalty used to fire here, on the ceiling. It now fires
            // on the first red brick instead (see the brick handler), because
            // reaching the red layer is an achievement worth a cost, whereas
            // touching the ceiling is something the ball does constantly.

            clampBallEnergyAndSpeed(b);
        }

        if (!ceilingHit && wallHit) {
            // Walls re-energize, but less than the ceiling
            b.baseSpeed = Math.min(MAX_BALL_SPEED, b.baseSpeed * WALL_BOOST + WALL_BOOST_ADD);
            b.turbulence = Math.min(TURBULENCE_MAX, (b.turbulence || 0) + TURBULENCE_WALL_ADD);
            nudgeVelocity(b, WALL_DEFLECT);
            clampBallEnergyAndSpeed(b);
        }

        // Paddle collision — flat disk deflection
        if (b.velocity.y < 0) {
            let deflected = false;
            for (let i = 0; i < paddles.length; i++) {
                if (!players[i].alive) continue;
                const paddle = paddles[i];

                const thicknessY = PADDLE_THICKNESS * ((paddle.scale && typeof paddle.scale.y === 'number') ? paddle.scale.y : 1);
                const topY = paddle.position.y + thicknessY * 0.5;
                if (b.position.y > topY + BALL_RADIUS + 0.35) continue;

                const dx = b.position.x - paddle.position.x;
                const dz = b.position.z - paddle.position.z;

                // Square paddle, square test. The old radial check meant the ball
                // bounced off an invisible circle while the player saw corners, so
                // near-corner hits missed for no reason the player could see.
                const pR = paddle.paddleRadius;
                const overlapX = Math.abs(dx) - pR;
                const overlapZ = Math.abs(dz) - pR;
                if (overlapX < BALL_RADIUS && overlapZ < BALL_RADIUS) {
                    // Paddle re-energizes the ball: always enough to reach the ceiling if unobstructed
                    const launch = isMulti ? PADDLE_LAUNCH_MULTI : (gameMode === 'easy' ? PADDLE_LAUNCH_EASY : PADDLE_LAUNCH_HARD);
                    b.baseSpeed = Math.max(b.baseSpeed, launch);

                    // Aim upward with a controllable horizontal component based on hit offset
                    const upBias = 1.35;
                    // Aim from WHERE on the paddle it struck, per axis, rather
                    // than radially from the centre. Hitting the right edge sends
                    // it right, the middle sends it straight up, and the two axes
                    // are independent, which is what makes a square paddle
                    // steerable instead of merely present.
                    const dirX = Math.max(-1, Math.min(1, dx / Math.max(0.001, pR)));
                    const dirZ = Math.max(-1, Math.min(1, dz / Math.max(0.001, pR)));
                    b.velocity.set(
                        dirX * 0.75 + b.velocity.x * 0.25,
                        upBias,
                        dirZ * 0.75 + b.velocity.z * 0.25
                    );

                    // Slight randomness so repeated hits don't create a deterministic loop
                    nudgeVelocity(b, 0.018);

                    // Transfer spin from tangential components
                    b.spin.x += b.velocity.z * SPIN_TRANSFER;
                    b.spin.z -= b.velocity.x * SPIN_TRANSFER;

                    clampBallEnergyAndSpeed(b);

                    // Place ball just above the paddle surface
                    b.position.y = topY + BALL_RADIUS + 0.02;

                    // Hitting the paddle calms turbulence (clean "launch")
                    b.turbulence = Math.max(0, (b.turbulence || 0) * 0.35);

                    // The ball now belongs to this player (it becomes their color, their life is at risk)
                    if (isMulti) {
                        b.belongsTo = i;
                        b.liabilityOwner = i;
                        b.material.color.setHex(PLAYER_COLORS[i]);
                        b.material.emissive.setHex(PLAYER_COLORS[i]);
                        b.material.emissiveIntensity = 0.5;
                    }
                    b.lastTouchedBy = i;

                    deflected = true;
                    break;
                }
            }

            // Ball fell through
            if (!deflected && b.position.y < (-HALF_H - 1)) {
                if (isMulti) {
                    // Multiplayer: ONLY the liable player loses a life; other players unaffected.
                    const liable = (typeof b.liabilityOwner === 'number' && b.liabilityOwner >= 0) ? b.liabilityOwner : -1;

                    // Remove the fallen ball
                    b.alive = false;
                    b.visible = false;
                    scene.remove(b);
                    if (b.groundMarker) scene.remove(b.groundMarker);
                    if (b.wallGlow) scene.remove(b.wallGlow);

                    if (liable >= 0 && players[liable] && players[liable].alive) {
                        players[liable].lives = Math.max(0, (players[liable].lives || 0) - 1);

                        if (players[liable].lives <= 0) {
                            // Eliminate the player (remove their paddle)
                            players[liable].alive = false;
                            const pad = paddles[liable];
                            if (pad) {
                                pad.visible = false;
                                scene.remove(pad);
                            }

                            // Remove any remaining balls liable to this player
                            balls.forEach(bl => {
                                if (!bl.alive) return;
                                if (bl.liabilityOwner === liable) {
                                    bl.alive = false;
                                    bl.visible = false;
                                    scene.remove(bl);
                                }
                            });
                        } else {
                            // New life: restore owner's paddle to normal size.
                            setPaddlePenalty(liable, false);
                            // Respawn a fresh neutral ball liable to that player
                            spawnBall(liable, SPEED_MULTI, true);
                        }
                    }

                    // Game over when <= 1 player remains alive
                    const alivePlayers = players.filter(pl => pl.alive);
                    if (alivePlayers.length <= 1) {
                        let best = players[0];
                        for (let pl of players) if (pl.score > best.score) best = pl;
                        if (alivePlayers.length === 1) {
                            const winner = alivePlayers[0];
                            endGame(`Player ${winner.id + 1} wins! (${winner.score} pts)`);
                        } else {
                            endGame(`Game over! Player ${best.id + 1} wins with ${best.score} pts!`);
                        }
                    }
                } else {
                    // Solo play: standard life loss
                    players[0].lives--;
                    _bbEmit('life_lost', {});
                    b.alive = false;
                    b.visible = false;
                    scene.remove(b);
                    if (b.groundMarker) scene.remove(b.groundMarker);
                    if (b.wallGlow) scene.remove(b.wallGlow);
                    if (players[0].lives <= 0) {
                        endGame('Game Over');
                    } else {
                        // New life: restore paddle to normal; next ceiling hit can shrink again.
                        setPaddlePenalty(0, false);
                        // Respawn a new ball
                        const spd = gameMode === 'easy' ? SPEED_EASY : SPEED_HARD;
                        spawnBall(0, spd, false);
                    }
                }
            }
        }

        // Brick collision — sphere vs AABB with proper surface normal
        // Faces → clean reflection, edges → diagonal deflection, corners → ball sent back
        let hitBrick = false;
        bricks.forEach(brick => {
            if (hitBrick || !brick.visible) return;

            // Find the closest point on the brick AABB to the ball center
            const bx = brick.position.x, by = brick.position.y, bz = brick.position.z;
            const closestX = Math.max(bx - brickHW, Math.min(bx + brickHW, b.position.x));
            const closestY = Math.max(by - brickHH, Math.min(by + brickHH, b.position.y));
            const closestZ = Math.max(bz - brickHD, Math.min(bz + brickHD, b.position.z));

            // Distance from ball center to closest point on brick
            const dx = b.position.x - closestX;
            const dy = b.position.y - closestY;
            const dz = b.position.z - closestZ;
            const distSq = dx * dx + dy * dy + dz * dz;

            if (distSq < BALL_RADIUS * BALL_RADIUS) {
                // Contact! Compute surface normal at the hit point
                const dist = Math.sqrt(distSq);
                let nx, ny, nz;

                if (dist < 0.001) {
                    // Ball center is inside brick — use velocity to push out
                    nx = -b.velocity.x;
                    ny = -b.velocity.y;
                    nz = -b.velocity.z;
                    const vLen = Math.sqrt(nx * nx + ny * ny + nz * nz);
                    nx /= vLen; ny /= vLen; nz /= vLen;
                } else {
                    // Normal from closest point on brick surface to ball center
                    // This naturally blends axes for edge/corner hits:
                    //   Face hit:   normal is (1,0,0), (0,1,0), or (0,0,1)
                    //   Edge hit:   normal is diagonal (1,1,0), (1,0,1), etc
                    //   Corner hit: normal is (1,1,1) — sends ball back the way it came
                    nx = dx / dist;
                    ny = dy / dist;
                    nz = dz / dist;
                }

                // Reflect velocity across the surface normal: v' = v - 2(v·n)n
                const dot = b.velocity.x * nx + b.velocity.y * ny + b.velocity.z * nz;
                b.velocity.x -= 2 * dot * nx;
                b.velocity.y -= 2 * dot * ny;
                b.velocity.z -= 2 * dot * nz;

                // Push ball out of brick
                const penetration = BALL_RADIUS - dist;
                b.position.x += nx * penetration;
                b.position.y += ny * penetration;
                b.position.z += nz * penetration;

                brick.visible = false;
                hitBrick = true;

                // Server-authoritative score audit (kernel hybrid mode).
                _bbEmit('brick_hit', { layer: brick.layer | 0 });

                // Points go to whoever last touched the ball
                if (typeof b.lastTouchedBy === 'number' && b.lastTouchedBy >= 0 && players[b.lastTouchedBy]) {
                    players[b.lastTouchedBy].score += 100;
                }

                // Bricks absorb energy; higher-energy impacts get absorbed more.
                const speedFactor = Math.max(0, b.baseSpeed - MIN_BALL_SPEED);
                const absorb = THREE.MathUtils.clamp(
                    BRICK_ABSORB_BASE - speedFactor * BRICK_ABSORB_SPEED_FACTOR,
                    0.90,
                    BRICK_ABSORB_BASE
                );
                b.baseSpeed *= absorb;

                // Extra randomness on brick hits so the AI can't precompute a clean trajectory
                b.turbulence = Math.min(TURBULENCE_MAX, (b.turbulence || 0) + TURBULENCE_BRICK_ADD);
                nudgeVelocity(b, BRICK_DEFLECT);

                // Final-layer boost: speed up exactly once per ball when it hits the last layer.
                if (!b.finalLayerSpeedApplied && brick.layer === FINAL_LAYER_INDEX) {
                    b.baseSpeed = Math.min(MAX_BALL_SPEED, b.baseSpeed * FINAL_LAYER_SPEED_MULT);
                    b.finalLayerSpeedApplied = true;

                    // Reaching red costs you paddle. Once only: the flag lives on
                    // the BALL, so a second red brick does not shrink it again,
                    // and losing the ball restores full size until the next ball
                    // works its way back up to red.
                    //
                    // In multiplayer the paddle that pays is the one that last
                    // touched this ball, which is the paddle that earned the hit.
                    const liableIdx = isMulti ? b.lastTouchedBy : 0;
                    if (paddles[liableIdx] && !b.redPenaltyApplied) {
                        setPaddlePenalty(liableIdx, true);
                        b.redPenaltyApplied = true;
                    }
                }

                // Never allow energy to fall below the safe minimum
                if (b.baseSpeed < MIN_BALL_SPEED) b.baseSpeed = MIN_BALL_SPEED;
                clampBallEnergyAndSpeed(b);
            }
        });
    });

    // Ball-ball collisions — elastic along contact normal, preserve each ball's speed
    for (let i = 0; i < balls.length; i++) {
        if (!balls[i].alive) continue;
        for (let j = i + 1; j < balls.length; j++) {
            if (!balls[j].alive) continue;
            const d = balls[i].position.distanceTo(balls[j].position);
            if (d < BALL_RADIUS * 2) {
                const a = balls[i], b = balls[j];

                // Contact normal from b to a
                const nx = (a.position.x - b.position.x) / (d || 0.001);
                const ny = (a.position.y - b.position.y) / (d || 0.001);
                const nz = (a.position.z - b.position.z) / (d || 0.001);

                // Relative velocity along normal
                const dvx = a.velocity.x - b.velocity.x;
                const dvy = a.velocity.y - b.velocity.y;
                const dvz = a.velocity.z - b.velocity.z;
                const dvDotN = dvx * nx + dvy * ny + dvz * nz;

                // Only resolve if approaching
                if (dvDotN < 0) {
                    // Exchange normal component (equal mass elastic)
                    a.velocity.x -= dvDotN * nx;
                    a.velocity.y -= dvDotN * ny;
                    a.velocity.z -= dvDotN * nz;
                    b.velocity.x += dvDotN * nx;
                    b.velocity.y += dvDotN * ny;
                    b.velocity.z += dvDotN * nz;

                    // Preserve each ball's individual speed (forward momentum)
                    const spdA = a.velocity.length();
                    const spdB = b.velocity.length();
                    if (spdA > 0.001) a.velocity.multiplyScalar(a.baseSpeed / spdA);
                    if (spdB > 0.001) b.velocity.multiplyScalar(b.baseSpeed / spdB);
                }

                // Separate balls
                const overlap = BALL_RADIUS * 2 - d;
                a.position.x += nx * overlap / 2;
                a.position.y += ny * overlap / 2;
                a.position.z += nz * overlap / 2;
                b.position.x -= nx * overlap / 2;
                b.position.y -= ny * overlap / 2;
                b.position.z -= nz * overlap / 2;
            }
        }
    }

    // Check win
    if (bricks.every(b => !b.visible)) {
        if (gameMode.startsWith('multi')) {
            let best = players[0];
            for (let p of players) if (p.score > best.score) best = p;
            endGame(`Player ${best.id + 1} wins with ${best.score} pts!`);
        } else {
            _bbEmit('level_clear', {});
            endGame('All bricks cleared!');
        }
    }

    // Update the floor projections after the balls move so their shadows stay
    // directly below the rendered position in the same frame.
    updateBallMarkers();
    updateHUD();
    renderer.render(scene, camera);
}

function updateHUD() {
    const hud = document.getElementById('hud');
    const isMulti = gameMode.startsWith('multi');

    if (isMulti) {
        hud.innerHTML = players.map((p, i) => {
            const colorHex = '#' + PLAYER_COLORS[i].toString(16).padStart(6, '0');
            const status = p.alive ? '' : ' (OUT)';
            const lives = typeof p.lives === 'number' ? p.lives : 0;
            return `<div style="color:${colorHex}">${i === 0 ? 'YOU' : `P${i + 1}`}: ${p.score} • ${lives} lives${status}</div>`;
        }).join('');
    } else {
        const p = players[0];
        hud.innerHTML =
            `<div>Score: ${p ? p.score : 0}</div>` +
            `<div>Balls: ${p ? p.lives : 0}</div>`;
    }
}

function endGame(msg) {
    gameActive = false;
    document.getElementById('menu').classList.remove('hidden');
    document.getElementById('hud').style.display = 'none';
    if (msg) {
        // Brief flash of result
        const hud = document.getElementById('hud');
        hud.style.display = 'block';
        hud.innerHTML = `<div style="font-size:24px;color:#ffcc00">${msg}</div>`;
        setTimeout(() => { hud.style.display = 'none'; }, 4000);
    }
}

// Manifold-first: pull tuning constants from manifold.game.json. Defaults
// declared at top of file are the fallback if the fetch fails (offline,
// 404, …) so the game stays playable.
async function loadManifoldParams() {
    try {
        const res = await fetch('manifold.game.json', { cache: 'no-cache' });
        if (!res.ok) return;
        const m = await res.json();
        window.__BB_MANIFOLD__ = m;
        const p = m.params || {};
        if (typeof p.phi === 'number') PHI = p.phi;
        if (typeof p.ball_radius === 'number') BALL_RADIUS = p.ball_radius;
        if (typeof p.paddle_radius === 'number') PADDLE_RADIUS = p.paddle_radius;
        if (typeof p.paddle_thickness === 'number') PADDLE_THICKNESS = p.paddle_thickness;
        if (typeof p.arena_height === 'number') ARENA_HEIGHT = p.arena_height;
        if (typeof p.reflection_resolution === 'number') REFLECTION_RES = p.reflection_resolution;
        if (typeof p.reflection_update_every === 'number') REFLECTION_UPDATE_EVERY = p.reflection_update_every;
        // Speeds are PHI-scaled — recompute against the (possibly updated) PHI.
        // Fallbacks come from the manifold seed, NOT from hand-picked literals.
        SPEED_EASY = (p.speed_easy_phi ?? __pick('speedEasyPhi', 0.25)) * PHI;
        SPEED_HARD = (p.speed_hard_phi ?? __pick('speedHardPhi', 0.4)) * PHI;
        SPEED_MULTI = (p.speed_multi_phi ?? __pick('speedMultiPhi', 0.3)) * PHI;
        MIN_BALL_SPEED = (p.min_ball_speed_phi ?? __pick('minBallSpeedPhi', 0.22)) * PHI;
        MAX_BALL_SPEED = (p.max_ball_speed_phi ?? __pick('maxBallSpeedPhi', 0.85)) * PHI;
    } catch (e) {
        console.warn('[brickbreaker3d] manifold params load failed; using defaults', e);
    }
}

// Initialize on load
window.addEventListener('load', async () => {
    await loadManifoldParams();
    initScene();
    animate();

    // ── MANIFOLD BRIDGE ───────────────────────────────────────────
    if (typeof ManifoldBridge !== 'undefined') {
        const m = window.__BB_MANIFOLD__ || {};
        ManifoldBridge.init({
            id: m.manifold || 'brickbreaker3d',
            version: m.version || '1.0.0',
            x: m.dimension?.x ?? 2,
            y: m.dimension?.y ?? 22,
            exposes: () => ({
                gameActive,
                gamePaused,
                mode: gameMode,
                playerCount: players.length,
                scores: players.map(p => ({ id: p.id, score: p.score, alive: p.alive })),
            }),
        });
    }
});

// Keyboard
const PADDLE_KEYS = new Set([
    'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'KeyA', 'KeyD', 'KeyW', 'KeyS',
]);

document.addEventListener('keydown', (e) => {
    if (e.code === 'Space') { gamePaused = !gamePaused; e.preventDefault(); }
    if (e.code === 'Escape') endGame();
    if (PADDLE_KEYS.has(e.code)) {
        keyHeld[e.code] = true;
        // The arrow keys scroll the page otherwise, which drags the board out
        // from under the player mid rally.
        e.preventDefault();
    }
});

document.addEventListener('keyup', (e) => {
    if (PADDLE_KEYS.has(e.code)) keyHeld[e.code] = false;
});

// Releasing focus must release the keys. Without this, alt-tabbing while holding
// left leaves the paddle drifting left forever, because the keyup lands on
// another window.
window.addEventListener('blur', () => {
    for (const k of PADDLE_KEYS) keyHeld[k] = false;
});
