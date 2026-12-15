// The 3D stage behind the Wrapped slides: one persistent three.js scene whose objects
// (star field, day-by-day skyline, model orbits, 24-hour clock, knot) fade in and out and whose
// camera glides as the story moves from slide to slide.
import {
	AmbientLight, BoxGeometry, BufferAttribute, BufferGeometry, CanvasTexture, Color, Group, InstancedMesh, LineBasicMaterial, LineLoop,
	Matrix4, Mesh, MeshBasicMaterial, MeshStandardMaterial, PerspectiveCamera, PointLight, Points, PointsMaterial, Scene,
	SphereGeometry, TorusKnotGeometry, Vector3, WebGLRenderer, AdditiveBlending,
} from 'three';
import type { WrappedPeriodData } from '../../../../src/wrappedData';

export type SceneMood = 'intro' | 'scale' | 'skyline' | 'models' | 'tools' | 'places' | 'spend' | 'tasks' | 'craft' | 'planet' | 'rhythm' | 'archetype' | 'moments' | 'journey' | 'fluency' | 'months' | 'takeaway' | 'summary';
type HeroObject = 'skyline' | 'orbits' | 'clock' | 'core';

interface MoodSpec {
	/** Accent pair, shared with the slide's CSS so type and scene agree. */
	colors: [number, number];
	camera: [number, number, number];
	lookAt: [number, number, number];
	/** Target visibility (0-1) per hero object; absent means hidden. */
	show: Partial<Record<HeroObject, number>>;
	/** Whether the hero object sits beside the text (wide panels) or behind it. */
	heroBeside: boolean;
	/** Star-field travel speed towards the camera, in units per second. */
	speed: number;
}

export const MOODS: Record<SceneMood, MoodSpec> = {
	intro: { colors: [0x8b6bff, 0xff4fa3], camera: [0, 0, 13], lookAt: [0, 0, 0], show: { core: 1 }, heroBeside: true, speed: 0.6 },
	scale: { colors: [0x00e0a4, 0x3d8bff], camera: [0, 0, 10], lookAt: [0, 0, 0], show: {}, heroBeside: false, speed: 9 },
	skyline: { colors: [0xffb02e, 0xff4f6d], camera: [0, 8, 21], lookAt: [0, 5.6, 0], show: { skyline: 1 }, heroBeside: false, speed: 0.3 },
	models: { colors: [0x4cc9ff, 0x9a6bff], camera: [0, 5, 14], lookAt: [0, 0, 0], show: { orbits: 1 }, heroBeside: true, speed: 0.4 },
	tools: { colors: [0xff7a3d, 0xffd23f], camera: [3, 1, 12], lookAt: [0, 0, 0], show: {}, heroBeside: false, speed: 2.2 },
	places: { colors: [0x2ee6c8, 0x2f9bff], camera: [-3, 2, 12], lookAt: [0, 0, 0], show: {}, heroBeside: false, speed: 1.4 },
	spend: { colors: [0xffd166, 0x3ddc84], camera: [3, -1, 12], lookAt: [0, 0, 0], show: {}, heroBeside: false, speed: 1.2 },
	tasks: { colors: [0xff8a5c, 0x8b6bff], camera: [-2, 1, 12], lookAt: [0, 0, 0], show: {}, heroBeside: false, speed: 1 },
	craft: { colors: [0xffd23f, 0x2ee6c8], camera: [2, 2, 12], lookAt: [0, 0, 0], show: {}, heroBeside: false, speed: 1.6 },
	planet: { colors: [0x3ddc84, 0x2f9bff], camera: [0, 3, 12], lookAt: [0, 0, 0], show: {}, heroBeside: false, speed: 0.5 },
	rhythm: { colors: [0xb97bff, 0x5c7cff], camera: [0, 7, 11], lookAt: [0, 0.6, 0], show: { clock: 1 }, heroBeside: true, speed: 0.3 },
	archetype: { colors: [0xff4fa3, 0xffb02e], camera: [0, 0, 10], lookAt: [0, 0, 0], show: { core: 1 }, heroBeside: true, speed: 0.8 },
	moments: { colors: [0x3ddc84, 0xd4ff3d], camera: [2, -1, 12], lookAt: [0, 0, 0], show: {}, heroBeside: false, speed: 1.8 },
	months: { colors: [0x5cc8ff, 0xffd166], camera: [1, 2, 13], lookAt: [0, 0, 0], show: {}, heroBeside: false, speed: 0.9 },
	journey: { colors: [0x4c9dff, 0x6bffd9], camera: [-2, 1, 12], lookAt: [0, 0, 0], show: {}, heroBeside: false, speed: 3.5 },
	fluency: { colors: [0x6bffd9, 0xb97bff], camera: [0, 2, 12], lookAt: [0, 0, 0], show: {}, heroBeside: false, speed: 1.1 },
	takeaway: { colors: [0xffc857, 0xff6b8b], camera: [-1, 1, 12], lookAt: [0, 0, 0], show: {}, heroBeside: false, speed: 2.4 },
	summary: { colors: [0x8b6bff, 0x00e0a4], camera: [0, 0, 13], lookAt: [0, 0, 0], show: {}, heroBeside: false, speed: 0.5 },
};

/** The mood's accent pair as CSS colors. */
export function moodCssColors(mood: SceneMood): [string, string] {
	const [a, b] = MOODS[mood].colors;
	return [`#${a.toString(16).padStart(6, '0')}`, `#${b.toString(16).padStart(6, '0')}`];
}

const STAR_COUNT = 1400;
const STAR_DEPTH = 60;
/** How quickly the scene eases towards a new mood, per second. */
const EASE_RATE = 2.6;
/**
 * How quickly a hero object that is leaving fades out, per second: faster than the rest of
 * the scene, so the previous slide's object is gone (about 0.6 s) before the next one is up,
 * instead of lingering while the camera swings towards the new mood.
 */
const HIDE_RATE = 7.5;
const SETTLE_STEP_SECONDS = 0.25;
/** Below this visibility a hero object is not drawn at all. */
const HIDDEN_BELOW = 0.02;
/** Panels wider than this (width / height) put the hero object beside the text. */
const WIDE_ASPECT = 1.25;
const HERO_OFFSET_X = 3.9;
const HERO_OBJECTS: readonly HeroObject[] = ['skyline', 'orbits', 'clock', 'core'];

/** Deterministic PRNG (mulberry32), so the star field is the same in every render and screenshot. */
function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** A soft round sprite, so a star is a glow and not the square a bare point renders as. */
function glowTexture(): CanvasTexture {
	const sprite = document.createElement('canvas');
	sprite.width = sprite.height = 64;
	const ctx = sprite.getContext('2d');
	if (ctx) {
		const glow = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
		glow.addColorStop(0, 'rgba(255, 255, 255, 1)');
		glow.addColorStop(0.35, 'rgba(255, 255, 255, 0.55)');
		glow.addColorStop(1, 'rgba(255, 255, 255, 0)');
		ctx.fillStyle = glow;
		ctx.fillRect(0, 0, 64, 64);
	}
	return new CanvasTexture(sprite);
}

interface SceneState {
	show: Record<HeroObject, number>;
	camera: Vector3;
	lookAt: Vector3;
	heroX: number;
	speed: number;
	colorA: Color;
	colorB: Color;
}

function disposeObject(object: Group): void {
	object.traverse(child => {
		const mesh = child as Mesh;
		mesh.geometry?.dispose();
		const material = mesh.material;
		if (Array.isArray(material)) { material.forEach(m => m.dispose()); } else { material?.dispose(); }
	});
	object.clear();
}

/**
 * Fades every material in a hero object with its visibility, on top of the opacity the
 * material was built with, so an object leaving the stage dims as it shrinks instead of
 * staying solid until it is switched off.
 */
function fadeGroup(object: Group, visibility: number): void {
	const opacity = Math.min(1, Math.max(0, visibility));
	object.traverse(child => {
		const material = (child as Mesh).material;
		for (const m of Array.isArray(material) ? material : material ? [material] : []) {
			if (m.userData.baseOpacity === undefined) { m.userData.baseOpacity = m.opacity; m.userData.baseTransparent = m.transparent; }
			m.opacity = m.userData.baseOpacity * opacity;
			m.transparent = m.userData.baseTransparent || opacity < 1;
		}
	});
}

export class WrappedScene {
	private readonly renderer: WebGLRenderer;
	private readonly scene = new Scene();
	private readonly camera = new PerspectiveCamera(50, 1, 0.1, 200);
	private readonly lightA = new PointLight(0xffffff, 260, 0, 2);
	private readonly lightB = new PointLight(0xffffff, 200, 0, 2);
	private readonly glow = glowTexture();
	private readonly stars: Points;
	private readonly groups: Record<HeroObject, Group> = { skyline: new Group(), orbits: new Group(), clock: new Group(), core: new Group() };
	private readonly planets: Array<{ mesh: Mesh; radius: number; speed: number; phase: number }> = [];
	private readonly state: SceneState;
	private readonly target: SceneState;
	private mood: SceneMood = 'intro';
	private skylineScale = 1;
	private aspect = 1;
	private elapsed = 0;
	private lastFrame = 0;
	private frameHandle = 0;
	private running = false;

	/**
	 * Throws when WebGL is unavailable; the caller falls back to the CSS backdrop. `fixedSize`
	 * renders at that many pixels instead of following the canvas on the page (video export).
	 */
	constructor(private readonly canvas: HTMLCanvasElement, private readonly reducedMotion: boolean, private readonly fixedSize?: { width: number; height: number }) {
		this.renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
		this.renderer.setClearColor(0x000000, 0);
		this.renderer.setPixelRatio(this.fixedSize ? 1 : Math.min(window.devicePixelRatio || 1, 2));
		this.state = this.makeState();
		this.target = this.makeState();
		this.lightA.position.set(-9, 9, 10);
		this.lightB.position.set(10, 3, 8);
		this.scene.add(new AmbientLight(0xffffff, 0.55), this.lightA, this.lightB);
		this.stars = this.buildStars();
		this.scene.add(this.stars);
		this.buildCore();
		for (const name of HERO_OBJECTS) { this.scene.add(this.groups[name]); }
		this.applyMoodTarget();
		this.snap();
		this.resize();
	}

	private makeState(): SceneState {
		return { show: { skyline: 0, orbits: 0, clock: 0, core: 0 }, camera: new Vector3(0, 0, 14), lookAt: new Vector3(), heroX: 0, speed: 0, colorA: new Color(), colorB: new Color() };
	}

	private buildStars(): Points {
		const random = seededRandom(20261209);
		const positions = new Float32Array(STAR_COUNT * 3);
		for (let i = 0; i < STAR_COUNT; i++) {
			const radius = 3 + random() * 26;
			const angle = random() * Math.PI * 2;
			positions[i * 3] = Math.cos(angle) * radius;
			positions[i * 3 + 1] = Math.sin(angle) * radius * 0.7;
			positions[i * 3 + 2] = -STAR_DEPTH + random() * (STAR_DEPTH + 12);
		}
		const geometry = new BufferGeometry();
		geometry.setAttribute('position', new BufferAttribute(positions, 3));
		const material = new PointsMaterial({ size: 0.26, map: this.glow, sizeAttenuation: true, transparent: true, opacity: 0.9, blending: AdditiveBlending, depthWrite: false });
		return new Points(geometry, material);
	}

	private buildCore(): void {
		const geometry = new TorusKnotGeometry(2.1, 0.55, 180, 18);
		const wire = new Mesh(geometry, new MeshBasicMaterial({ wireframe: true, transparent: true, opacity: 0.28 }));
		const dots = new Points(geometry, new PointsMaterial({ size: 0.1, map: this.glow, transparent: true, opacity: 0.9, blending: AdditiveBlending, depthWrite: false }));
		wire.name = 'core-wire';
		dots.name = 'core-dots';
		this.groups.core.add(wire, dots);
	}

	/** Rebuilds the data-driven objects for a period. */
	setData(period: WrappedPeriodData): void {
		this.buildSkyline(period.dailyTokens);
		this.buildOrbits((period.modelFamilies && period.modelFamilies.length > 0 ? period.modelFamilies : period.models).map(model => model.share));
		this.buildClock(period.rhythm.hourSessions, period.rhythm.peakHour);
		this.resize();
	}

	/** One tower per day, seven days per column, like a contribution graph stood on end. */
	private buildSkyline(dailyTokens: readonly number[]): void {
		const group = this.groups.skyline;
		disposeObject(group);
		const count = dailyTokens.length;
		if (count === 0) { return; }
		const columns = Math.ceil(count / 7);
		const max = Math.max(1, ...dailyTokens);
		const geometry = new BoxGeometry(0.78, 1, 0.78);
		geometry.translate(0, 0.5, 0);
		const mesh = new InstancedMesh(geometry, new MeshStandardMaterial({ roughness: 0.38, metalness: 0.15 }), count);
		const [low, high] = MOODS.skyline.colors.map(hex => new Color(hex));
		const idle = new Color(0x2a2740);
		const matrix = new Matrix4();
		const color = new Color();
		for (let i = 0; i < count; i++) {
			const ratio = Math.sqrt(dailyTokens[i] / max);
			const height = dailyTokens[i] > 0 ? 0.25 + ratio * 6 : 0.08;
			matrix.makeScale(1, height, 1);
			matrix.setPosition(Math.floor(i / 7) - (columns - 1) / 2, 0, (i % 7) - 3);
			mesh.setMatrixAt(i, matrix);
			mesh.setColorAt(i, dailyTokens[i] > 0 ? color.copy(low).lerp(high, ratio) : idle);
		}
		mesh.instanceMatrix.needsUpdate = true;
		if (mesh.instanceColor) { mesh.instanceColor.needsUpdate = true; }
		group.add(mesh);
		this.skylineScale = Math.min(1.5, 23 / columns);
	}

	/** The top model families as planets around a core, sized by their share of tokens. */
	private buildOrbits(shares: readonly number[]): void {
		const group = this.groups.orbits;
		disposeObject(group);
		this.planets.length = 0;
		const [colorA, colorB] = MOODS.models.colors.map(hex => new Color(hex));
		group.add(new Mesh(new SphereGeometry(0.75, 32, 24), new MeshStandardMaterial({ color: 0xffffff, emissive: colorB, emissiveIntensity: 0.9, roughness: 0.4 })));
		shares.forEach((share, index) => {
			const radius = 1.7 + index * 0.72;
			const ringPoints: Vector3[] = [];
			for (let step = 0; step < 96; step++) {
				const angle = (step / 96) * Math.PI * 2;
				ringPoints.push(new Vector3(Math.cos(angle) * radius, 0, Math.sin(angle) * radius));
			}
			group.add(new LineLoop(new BufferGeometry().setFromPoints(ringPoints), new LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.18 })));
			const tint = colorA.clone().lerp(colorB, shares.length > 1 ? index / (shares.length - 1) : 0);
			const mesh = new Mesh(new SphereGeometry(0.22 + Math.sqrt(share) * 0.75, 28, 20), new MeshStandardMaterial({ color: tint, emissive: tint, emissiveIntensity: 0.18, roughness: 0.3 }));
			group.add(mesh);
			this.planets.push({ mesh, radius, speed: 0.55 / (1 + index * 0.45), phase: index * 2.1 });
		});
		group.rotation.x = 0.42;
		this.placePlanets();
	}

	private placePlanets(): void {
		for (const planet of this.planets) {
			const angle = planet.phase + this.elapsed * planet.speed;
			planet.mesh.position.set(Math.cos(angle) * planet.radius, 0, Math.sin(angle) * planet.radius);
		}
	}

	/** Twenty-four bars in a ring, one per hour of the day; midnight faces the camera. */
	private buildClock(hourSessions: readonly number[], peakHour: number): void {
		const group = this.groups.clock;
		disposeObject(group);
		const max = Math.max(1, ...hourSessions);
		const [colorA, colorB] = MOODS.rhythm.colors.map(hex => new Color(hex));
		const geometry = new BoxGeometry(0.42, 1, 0.42);
		geometry.translate(0, 0.5, 0);
		hourSessions.forEach((sessions, hour) => {
			const angle = (hour / 24) * Math.PI * 2;
			const isPeak = hour === peakHour;
			const tint = isPeak ? new Color(0xffffff) : colorA.clone().lerp(colorB, sessions / max);
			const bar = new Mesh(geometry, new MeshStandardMaterial({ color: tint, emissive: tint, emissiveIntensity: isPeak ? 0.7 : 0.2, roughness: 0.35 }));
			bar.scale.y = 0.12 + (sessions / max) * 3;
			bar.position.set(Math.sin(angle) * 2.9, 0, Math.cos(angle) * 2.9);
			group.add(bar);
		});
	}

	setMood(mood: SceneMood): void {
		this.mood = mood;
		this.applyMoodTarget();
		if (this.reducedMotion) { this.snap(); this.renderOnce(); }
	}

	private applyMoodTarget(): void {
		const spec = MOODS[this.mood];
		for (const name of HERO_OBJECTS) { this.target.show[name] = spec.show[name] ?? 0; }
		this.target.camera.set(...spec.camera);
		this.target.lookAt.set(...spec.lookAt);
		this.target.heroX = spec.heroBeside && this.aspect > WIDE_ASPECT ? HERO_OFFSET_X : 0;
		this.target.speed = spec.speed;
		this.target.colorA.setHex(spec.colors[0]);
		this.target.colorB.setHex(spec.colors[1]);
	}

	/** Jumps straight to the target mood, for the first frame and for reduced motion. */
	private snap(): void {
		this.ease(1);
	}

	/** `hideAmount` is the faster step a fading hero object takes; it defaults to `amount`. */
	private ease(amount: number, hideAmount = amount): void {
		const { state, target } = this;
		for (const name of HERO_OBJECTS) {
			const step = target.show[name] < state.show[name] ? hideAmount : amount;
			state.show[name] += (target.show[name] - state.show[name]) * step;
		}
		state.camera.lerp(target.camera, amount);
		state.lookAt.lerp(target.lookAt, amount);
		state.heroX += (target.heroX - state.heroX) * amount;
		state.speed += (target.speed - state.speed) * amount;
		state.colorA.lerp(target.colorA, amount);
		state.colorB.lerp(target.colorB, amount);
	}

	private applyState(): void {
		const { state } = this;
		this.camera.position.copy(state.camera);
		this.camera.lookAt(state.lookAt);
		this.lightA.color.copy(state.colorA);
		this.lightB.color.copy(state.colorB);
		(this.stars.material as PointsMaterial).color.copy(state.colorA).lerp(state.colorB, 0.5).lerp(new Color(0xffffff), 0.45);
		const narrow = Math.min(1, this.aspect / WIDE_ASPECT);
		for (const name of HERO_OBJECTS) {
			const group = this.groups[name];
			const visibility = state.show[name];
			group.visible = visibility > HIDDEN_BELOW;
			const scale = name === 'skyline' ? this.skylineScale * narrow : 0.6 + 0.4 * narrow;
			// The skyline grows up from the ground (its footprint shrinks a little too, so no flat
			// floor of tiles is left behind); everything else scales in from a point.
			const spread = name === 'skyline' ? 0.7 + 0.3 * visibility : visibility;
			group.scale.set(scale * spread, scale * visibility, scale * spread);
			group.position.x = name === 'skyline' ? 0 : state.heroX;
			// A leaving skyline also sinks, so its last tiles drop out of view below the text
			// instead of lying across it while the camera swings to the next mood.
			group.position.y = name === 'skyline' ? -3 * (1 - visibility) : 0;
			if (group.visible) { fadeGroup(group, visibility); }
		}
		const wire = this.groups.core.getObjectByName('core-wire') as Mesh | undefined;
		const dots = this.groups.core.getObjectByName('core-dots') as Points | undefined;
		if (wire) { (wire.material as MeshBasicMaterial).color.copy(state.colorA); }
		if (dots) { (dots.material as PointsMaterial).color.copy(state.colorB); }
	}

	private advance(deltaSeconds: number): void {
		this.elapsed += deltaSeconds;
		const positions = this.stars.geometry.getAttribute('position') as BufferAttribute;
		const travel = this.state.speed * deltaSeconds;
		for (let i = 0; i < STAR_COUNT; i++) {
			let z = positions.getZ(i) + travel;
			if (z > 12) { z -= STAR_DEPTH + 12; }
			positions.setZ(i, z);
		}
		positions.needsUpdate = true;
		this.stars.rotation.z = this.elapsed * 0.012;
		this.groups.core.rotation.set(this.elapsed * 0.16, this.elapsed * 0.22, 0);
		this.groups.clock.rotation.y = Math.sin(this.elapsed * 0.25) * 0.35;
		this.groups.skyline.rotation.y = Math.sin(this.elapsed * 0.18) * 0.12;
		this.placePlanets();
	}

	private readonly frame = (time: number): void => {
		if (!this.running) { return; }
		const deltaSeconds = Math.min(0.1, (time - (this.lastFrame || time)) / 1000);
		this.lastFrame = time;
		this.step(deltaSeconds);
		this.frameHandle = requestAnimationFrame(this.frame);
	};

	/** Moves the scene on by this much time and draws it. */
	step(deltaSeconds: number): void {
		this.ease(1 - Math.exp(-deltaSeconds * EASE_RATE), 1 - Math.exp(-deltaSeconds * HIDE_RATE));
		this.advance(deltaSeconds);
		this.renderOnce();
	}

	/**
	 * Jumps to a mood at rest, this much later, and draws it once. For stills: stepping there would
	 * draw frames nobody sees, which blocks the page for seconds without a graphics card.
	 */
	settle(mood: SceneMood, seconds: number): void {
		this.mood = mood;
		this.applyMoodTarget();
		this.snap();
		// In short steps, because a star that passes the camera moves back once per step.
		for (let at = 0; at < seconds; at += SETTLE_STEP_SECONDS) { this.advance(SETTLE_STEP_SECONDS); }
		this.renderOnce();
	}

	private renderOnce(): void {
		this.applyState();
		this.renderer.render(this.scene, this.camera);
	}

	/** Starts the render loop; with reduced motion a single still frame is drawn instead. */
	start(): void {
		if (this.reducedMotion) { this.snap(); this.renderOnce(); return; }
		if (this.running) { return; }
		this.running = true;
		this.lastFrame = 0;
		this.frameHandle = requestAnimationFrame(this.frame);
	}

	stop(): void {
		this.running = false;
		cancelAnimationFrame(this.frameHandle);
	}

	resize(): void {
		const width = this.fixedSize?.width ?? (this.canvas.clientWidth || 1);
		const height = this.fixedSize?.height ?? (this.canvas.clientHeight || 1);
		this.aspect = width / height;
		this.renderer.setSize(width, height, false);
		this.camera.aspect = this.aspect;
		this.camera.updateProjectionMatrix();
		this.applyMoodTarget();
		if (this.reducedMotion || !this.running) { this.snap(); this.renderOnce(); }
	}

	dispose(): void {
		this.stop();
		for (const name of HERO_OBJECTS) { disposeObject(this.groups[name]); }
		this.stars.geometry.dispose();
		(this.stars.material as PointsMaterial).dispose();
		this.glow.dispose();
		this.renderer.dispose();
	}
}
