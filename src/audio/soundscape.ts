/**
 * 鱼台县城 3D 骑行 —— 零依赖 Web Audio 速度联动声景
 *
 * 纯 Web Audio API 实时程序化合成（零版权风险、零音频资源加载）：
 *  - 轮胎滚阻路噪：粉红噪声 + 随车速动态扫频的带通滤波器（320–900 Hz），区分沥青 / 跨河桥面；
 *  - 自行车棘轮滑行“哒哒”声：车速 > 1.8 m/s 且 isCoasting 时，按车轮转速触发棘爪-棘轮瞬态
 *    （2.4 kHz 主瞬态 + 4.9 kHz 金属棘爪脆响 + 1.1 kHz 花鼓腔体，纯指数衰减无噪声泥）；
 *  - 耳畔风噪：双声道低通布朗噪声，按 max(0, speed - 3.5)² 平滑拉升；
 *  - 黄铜车铃：三泛音金属加法合成（1318 / 2637 / 3890 Hz）+ 双泛音微失谐颤动 + 轻击瞬态，空格键触发；
 *  - 午后微风 + 西支河水声：轻柔环境底噪；nearWater 时平滑淡入低通水波声；
 *  - 夏日县城梧桐蝉鸣 + 稀疏鸟鸣：极轻的带通噪声脉动 + 随机短促啁啾，骑行加速时随环境总线淡出；
 *    - afternoon：法桐蝉鸣最盛 + 明亮多音节麻雀啁啾 + 轻风；
 *    - golden：暖风阵阵（更厚润的低通微风与缓慢 LFO 呼吸）、蝉声柔化、鸟鸣温软；
 *    - dusk：麻雀与蝉渐歇、蟋蟀淡入，并在西支河畔（nearWater 加权）传来远方蛙鸣；
 *  - 西支河大桥伸缩缝：桥面按行驶距离周期性触发“咚-哒”双轮闷响（前轮先过、后轮约 1.05 m 后跟进）。
 *
 * 生命周期：
 *  - 首次按键 / 点击幂等 unlock()（可自动绑定）；
 *  - setMuted() 一键静音；
 *  - 在任意 `?bot=...` 无头模式下完全禁用（零分配、不创建 AudioContext、不绑定监听、不抛错）。
 */
export type RoadSurface = 'asphalt' | 'bridge';

export type TimeOfDay = 'afternoon' | 'golden' | 'dusk';

export interface SoundscapeState {
  /** 骑行速度（m/s） */
  speed: number;
  /** 是否处于滑行（不踩踏）状态 */
  isCoasting: boolean;
  /** 路面类型：普通沥青 / 跨河桥面，默认 'asphalt' */
  surface?: RoadSurface;
  /** 靠近西支河水系程度：0–1 或布尔值，默认 0 */
  nearWater?: number | boolean;
  /** 时段：午后 / 金色黄昏 / 暮色，调节蝉鸣、鸟鸣、微风与蟋蟀/蛙鸣比例，缺省保留当前时段 */
  timeOfDay?: TimeOfDay;
}

export interface SoundscapeOptions {
  /** 强制无头禁用；默认根据 URL 的任意 `?bot=...` 参数自动判断 */
  headless?: boolean;
  /** 自动绑定首次 pointerdown / keydown 触发 unlock()，默认 true */
  autoBind?: boolean;
  /** 绑定空格键触发黄铜车铃，默认 true */
  bindSpaceKey?: boolean;
  /** 初始静音状态，默认 false */
  muted?: boolean;
  /** 总音量 0–1，默认 0.9 */
  volume?: number;
}

/** 检测无头机器人模式（任意非空 ?bot=... 参数，包括 ?bot=audit / ?bot=bench） */
export function isHeadlessAudioMode(search?: string): boolean {
  const s =
    search ?? (typeof location !== 'undefined' && location ? location.search : '');
  return /(?:^|[?&])bot=[^&#]+/i.test(s);
}

const WHEEL_CIRCUMFERENCE = 2.05; // 26 寸轮 ≈ 2.05 m
const WHEELBASE_M = 1.05; // 前后轮轴距（米）：后轮过伸缩缝的延迟 = 轴距 / 车速
const CLICKS_PER_WHEEL_REV = 12; // 棘轮每圈哒哒次数
const CLICK_TRAIN_RATE = 24; // 棘轮循环缓冲基准点击率（次/秒）
const MAX_COUNTDOWN = 99;
const BRIDGE_JOINT_SPACING_M = 14; // 西支河大桥伸缩缝间距（米）
const AMBIENCE_TICK_MS = 1100; // 树梢环境声调度最小间隔（毫秒）

const RESOLVED_VOID: Promise<void> = Promise.resolve();
const NOOP = (): void => {};
const NOOP_KEY = (_e: KeyboardEvent): void => {};

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function isValidTimeOfDay(v: unknown): v is TimeOfDay {
  return v === 'afternoon' || v === 'golden' || v === 'dusk';
}

/** 三套时段氛围预设：蝉鸣 / 蟋蟀 / 鸟鸣比例 + 走廊微风（低通滤波、增益与 LFO 呼吸） */
interface TimeOfDayMix {
  /** 梧桐蝉鸣支路电平 */
  cicadaLevel: number;
  /** 蝉鸣带通中心频率（Hz） */
  cicadaFreq: number;
  /** 蝉鸣带通 Q 值 */
  cicadaQ: number;
  /** 暮色蟋蟀支路电平 */
  cricketLevel: number;
  /** 鸟鸣总线电平 */
  chirpLevel: number;
  /** 每次环境调度 tick 触发鸟鸣的概率 */
  birdProb: number;
  /** 微风低通底噪基准增益 */
  breezeGain: number;
  /** 微风低通截止频率（Hz） */
  breezeCutoff: number;
  /** 微风缓慢 LFO 呼吸频率（Hz） */
  breezeLfoRate: number;
  /** 微风缓慢 LFO 呼吸深度 */
  breezeLfoDepth: number;
}

const TIME_OF_DAY_MIX: Record<TimeOfDay, TimeOfDayMix> = {
  // 夏日午后：法桐蝉鸣最盛，麻雀在树冠间明亮叽喳，一阵轻风
  afternoon: {
    cicadaLevel: 0.013,
    cicadaFreq: 4200,
    cicadaQ: 4.2,
    cricketLevel: 0,
    chirpLevel: 1,
    birdProb: 0.42,
    breezeGain: 0.02,
    breezeCutoff: 430,
    breezeLfoRate: 0.11,
    breezeLfoDepth: 0.007,
  },
  // 金色黄昏：暖风阵阵、蝉声柔化、晚归鸟鸣更温软
  golden: {
    cicadaLevel: 0.0105,
    cicadaFreq: 3720,
    cicadaQ: 3.4,
    cricketLevel: 0.0045,
    chirpLevel: 0.62,
    birdProb: 0.26,
    breezeGain: 0.034,
    breezeCutoff: 560,
    breezeLfoRate: 0.085,
    breezeLfoDepth: 0.015,
  },
  // 暮色：麻雀与蝉渐歇，蟋蟀淡入，西支河畔蛙鸣远远传来
  dusk: {
    cicadaLevel: 0.0032,
    cicadaFreq: 3400,
    cicadaQ: 3.0,
    cricketLevel: 0.0115,
    chirpLevel: 0.14,
    birdProb: 0.08,
    breezeGain: 0.013,
    breezeCutoff: 340,
    breezeLfoRate: 0.075,
    breezeLfoDepth: 0.004,
  },
};

function createNoiseBuffer(
  ctx: BaseAudioContext,
  kind: 'pink' | 'brown',
  seconds: number,
  channels: number,
): AudioBuffer {
  const sr = ctx.sampleRate;
  const len = Math.floor(sr * seconds);
  const buf = ctx.createBuffer(channels, len, sr);
  for (let ch = 0; ch < channels; ch++) {
    const data = buf.getChannelData(ch);
    if (kind === 'brown') {
      let last = 0;
      for (let i = 0; i < len; i++) {
        const white = Math.random() * 2 - 1;
        last = (last + 0.02 * white) / 1.02;
        data[i] = last * 3.2;
      }
    } else {
      // Paul Kellet 粉红噪声近似
      let b0 = 0;
      let b1 = 0;
      let b2 = 0;
      let b3 = 0;
      let b4 = 0;
      let b5 = 0;
      let b6 = 0;
      for (let i = 0; i < len; i++) {
        const white = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.969 * b2 + white * 0.153852;
        b3 = 0.8665 * b3 + white * 0.3104856;
        b4 = 0.55 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.016898;
        const pink = b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362;
        b6 = white * 0.115926;
        data[i] = pink * 0.1;
      }
    }
  }
  return buf;
}

/**
 * 棘轮点击循环缓冲：每秒 24 次棘爪-棘轮“咔哒”瞬态，播放速率随车轮 RPM 调节。
 * 单次点击 = 2.4 kHz 主瞬态 + 4.9 kHz 金属棘爪脆响 + 1.1 kHz 花鼓腔体，
 * 纯指数衰减（无噪声泥），起振 ~0.24 ms 保持机械清脆感。
 */
function createClickTrainBuffer(ctx: BaseAudioContext): AudioBuffer {
  const sr = ctx.sampleRate;
  const seconds = 1.0;
  const len = Math.floor(sr * seconds);
  const buf = ctx.createBuffer(1, len, sr);
  const data = buf.getChannelData(0);

  const clickLen = Math.floor(sr * 0.024);
  const click = new Float32Array(clickLen);
  for (let i = 0; i < clickLen; i++) {
    const t = i / sr;
    const attack = 1 - Math.exp(-t * 4200);
    const primary = Math.sin(2 * Math.PI * 2400 * t) * 0.86 * Math.exp(-t * 255);
    const pawl = Math.sin(2 * Math.PI * 4900 * t) * 0.44 * Math.exp(-t * 430);
    const hub = Math.sin(2 * Math.PI * 1100 * t) * 0.24 * Math.exp(-t * 175);
    click[i] = (primary + pawl + hub) * attack;
  }

  const spacing = sr / CLICK_TRAIN_RATE;
  const clickCount = Math.floor(len / spacing);
  for (let c = 0; c < clickCount; c++) {
    // 每个棘爪齿轻微随机，避免过于机械的重复感
    const start = Math.floor(c * spacing);
    const gain = 0.9 + Math.random() * 0.1;
    for (let i = 0; i < clickLen && start + i < len; i++) {
      data[start + i] += click[i] * gain;
    }
  }
  // 归一化到 0.9，避免叠加削波
  let peak = 1e-4;
  for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(data[i]));
  const norm = 0.9 / peak;
  for (let i = 0; i < len; i++) data[i] *= norm;
  return buf;
}

interface SoundGraph {
  master: GainNode;
  bellBus: GainNode;
  asphaltFilter: BiquadFilterNode;
  asphaltGain: GainNode;
  bridgeFilter: BiquadFilterNode;
  bridgeGain: GainNode;
  bridgeLowFilter: BiquadFilterNode;
  bridgeLowGain: GainNode;
  windFilter: BiquadFilterNode;
  windGain: GainNode;
  clickSource: AudioBufferSourceNode;
  clickGain: GainNode;
  waterGain: GainNode;
  /** 街道走廊微风：低通 + 增益 + 慢呼吸 LFO（随时间时段调节） */
  breezeFilter: BiquadFilterNode;
  breezeGain: GainNode;
  breezeLfo: OscillatorNode;
  breezeLfoGain: GainNode;
  /** 环境声（蝉鸣 / 鸟鸣 / 蟋蟀 / 蛙鸣）总线：随车速淡出，给风噪让位 */
  ambienceGain: GainNode;
  /** 梧桐蝉鸣带通滤波（黄昏时降低中心频率与 Q 以柔化蝉声） */
  cicadaFilter: BiquadFilterNode;
  /** 梧桐蝉鸣脉动支路电平 */
  cicadaGain: GainNode;
  /** 暮色蟋蟀支路电平 */
  cricketGain: GainNode;
  /** 鸟鸣支路电平（随时段柔化） */
  chirpBus: GainNode;
  pinkBuffer: AudioBuffer;
  sources: AudioBufferSourceNode[];
  oscillators: OscillatorNode[];
}

/**
 * 骑行声景控制器。
 *
 * 典型用法：
 * ```ts
 * const sound = createSoundscape();
 * // 每帧：
 * sound.update({ speed: bike.speed, isCoasting: bike.isCoasting, surface, nearWater });
 * // 或单独切换时段：
 * sound.setTimeOfDay('golden');
 * ```
 */
export class Soundscape {
  private readonly disabled: boolean;
  private volume: number;
  private readonly bindSpaceKey: boolean;
  private readonly autoBind: boolean;
  private failed = false;
  private mutedFlag: boolean;
  private unlocked = false;
  private ctx: AudioContext | null = null;
  private graph: SoundGraph | null = null;
  private unlockPromise: Promise<void> | null = null;
  private resumePromise: Promise<void> | null = null;
  private lastApplyTime = -1;
  private lastStateTime = -1;
  private lastBellAt = -1;
  private bridgeJointDistance = 0;
  private ambienceTimer: number | null = null;
  private state: SoundscapeState = {
    speed: 0,
    isCoasting: false,
    surface: 'asphalt',
    nearWater: 0,
    timeOfDay: 'afternoon',
  };
  private readonly onPointerDown: () => void;
  private readonly onKeyDown: (e: KeyboardEvent) => void;

  constructor(options: SoundscapeOptions = {}) {
    const autoHeadless = isHeadlessAudioMode();
    const noDom = typeof window === 'undefined';
    this.disabled = options.headless ?? (autoHeadless || noDom);
    this.volume = clamp(options.volume ?? 0.9, 0, 1);
    this.mutedFlag = options.muted ?? false;
    this.autoBind = options.autoBind !== false;
    this.bindSpaceKey = options.bindSpaceKey !== false;

    if (this.disabled) {
      // 无头模式零开销：不创建闭包、不绑定任何 DOM 监听
      this.onPointerDown = NOOP;
      this.onKeyDown = NOOP_KEY;
      return;
    }

    this.onPointerDown = (): void => {
      if (this.autoBind) void this.unlock();
    };
    this.onKeyDown = (e: KeyboardEvent): void => {
      const isSpace = e.code === 'Space' || e.key === ' ';
      if (!isSpace) {
        if (this.autoBind) void this.unlock();
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          target.isContentEditable
        ) {
          return;
        }
      }
      if (!this.autoBind && !this.bindSpaceKey) return;
      if (!this.unlocked) {
        void this.unlock().then(() => {
          if (this.bindSpaceKey && !e.repeat) this.triggerBell();
        });
      } else {
        // 已建好音频图但 AudioContext 仍未 running（如上次 resume() 被浏览器拒绝）：
        // 按空格同样重试恢复，避免声音永久静音
        if (this.ctx && this.ctx.state !== 'running' && this.ctx.state !== 'closed') {
          void this.unlock();
        }
        if (this.bindSpaceKey && !e.repeat) {
          this.triggerBell();
        }
      }
    };

    if (this.autoBind && typeof window !== 'undefined') {
      window.addEventListener('pointerdown', this.onPointerDown, { passive: true });
    }
    if ((this.autoBind || this.bindSpaceKey) && typeof window !== 'undefined') {
      window.addEventListener('keydown', this.onKeyDown);
    }
  }

  /** 当前是否处于可用模式（非无头禁用、且音频初始化未失败） */
  get enabled(): boolean {
    return !this.disabled && !this.failed;
  }

  /** 是否已解锁并开始发声 */
  get ready(): boolean {
    return this.enabled && this.unlocked;
  }

  get muted(): boolean {
    return this.mutedFlag;
  }

  get isHeadless(): boolean {
    return this.disabled;
  }

  /**
   * 首次按键/点击后解锁 AudioContext（幂等）。
   * 若音频图已建好但 AudioContext 尚未 running（如上一次 resume() 被拒或处于 interrupted），
   * 会在此次用户手势中重试 resume()；已在 running 时零分配直接返回已 resolve 的 Promise。
   * 无头模式或环境不支持 Web Audio 时同样直接返回已 resolve 的 Promise，不会抛错。
   */
  unlock(): Promise<void> {
    if (this.disabled || !this.enabled) return RESOLVED_VOID;
    if (this.unlocked) {
      const ctx = this.ctx;
      if (ctx && ctx.state !== 'running' && ctx.state !== 'closed') {
        return this.resumeContextIfNeeded();
      }
      return RESOLVED_VOID;
    }
    if (this.unlockPromise) return this.unlockPromise;
    const pending = this.initAudio();
    this.unlockPromise = pending;
    // initAudio 结束后清空缓存（unlocked / failed 守卫保证音频图只会构建一次）
    const clear = (): void => {
      if (this.unlockPromise === pending) this.unlockPromise = null;
    };
    pending.then(clear, clear);
    return pending;
  }

  /**
   * 若 AudioContext 处于 suspended / interrupted 等非 running 状态则重试 resume()；
   * 并发调用共享同一个 in-flight Promise，settle 后总是清空以便后续用户手势重试。
   */
  private resumeContextIfNeeded(): Promise<void> {
    const ctx = this.ctx;
    if (!ctx) return RESOLVED_VOID;
    if (ctx.state === 'running' || ctx.state === 'closed') return RESOLVED_VOID;
    if (this.resumePromise) return this.resumePromise;
    let resumeCall: Promise<void>;
    try {
      resumeCall = ctx.resume();
    } catch {
      return RESOLVED_VOID;
    }
    let pending: Promise<void>;
    pending = resumeCall
      .then(
        () => {
          if (this.ctx === ctx && ctx.state === 'running') {
            this.lastApplyTime = -1;
            this.applyState(true);
            this.applyMaster(true);
          }
        },
        () => {
          /* 浏览器可能在无用户手势时拒绝 resume；保留 unlocked，下次用户手势重试 */
        },
      )
      .finally(() => {
        if (this.resumePromise === pending) this.resumePromise = null;
      });
    this.resumePromise = pending;
    return pending;
  }

  private async initAudio(): Promise<void> {
    if (typeof window === 'undefined') {
      this.failed = true;
      return;
    }
    const w = window as unknown as {
      AudioContext?: typeof AudioContext;
      webkitAudioContext?: typeof AudioContext;
    };
    const Ctor = w.AudioContext ?? w.webkitAudioContext;
    if (!Ctor) {
      this.failed = true;
      return;
    }
    let ctx: AudioContext;
    try {
      ctx = new Ctor();
    } catch {
      this.failed = true;
      return;
    }
    this.ctx = ctx;
    try {
      this.buildGraph(ctx);
    } catch {
      this.failed = true;
      this.ctx = null;
      try {
        void ctx.close();
      } catch {
        /* ignore */
      }
      return;
    }
    this.unlocked = true;
    this.lastApplyTime = -1;
    this.applyState(true);
    this.applyMaster(true);
    // 首次尝试恢复 AudioContext；若被拒绝，后续用户手势会通过 resumeContextIfNeeded() 重试
    await this.resumeContextIfNeeded();
  }

  private buildGraph(ctx: AudioContext): void {
    const master = ctx.createGain();
    master.gain.value = 0;
    master.connect(ctx.destination);

    const pink = createNoiseBuffer(ctx, 'pink', 3, 1);
    const brown = createNoiseBuffer(ctx, 'brown', 4, 2);
    const clickBuf = createClickTrainBuffer(ctx);
    const sources: AudioBufferSourceNode[] = [];
    const oscillators: OscillatorNode[] = [];

    const makeSource = (buffer: AudioBuffer): AudioBufferSourceNode => {
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = true;
      src.start(0);
      sources.push(src);
      return src;
    };

    // --- 轮胎滚阻路噪：粉红噪声 → 动态带通（沥青 / 桥面两条支路） ---
    const pinkSrc = makeSource(pink);

    const asphaltFilter = ctx.createBiquadFilter();
    asphaltFilter.type = 'bandpass';
    asphaltFilter.frequency.value = 420;
    asphaltFilter.Q.value = 0.75;
    const asphaltGain = ctx.createGain();
    asphaltGain.gain.value = 0;
    pinkSrc.connect(asphaltFilter).connect(asphaltGain).connect(master);

    const bridgeFilter = ctx.createBiquadFilter();
    bridgeFilter.type = 'bandpass';
    bridgeFilter.frequency.value = 620;
    bridgeFilter.Q.value = 2.4;
    const bridgeGain = ctx.createGain();
    bridgeGain.gain.value = 0;
    pinkSrc.connect(bridgeFilter).connect(bridgeGain).connect(master);

    // 桥面空腔低频轰鸣：比沥青更低沉、更有“桥板共振”质感
    const bridgeLowFilter = ctx.createBiquadFilter();
    bridgeLowFilter.type = 'bandpass';
    bridgeLowFilter.frequency.value = 118;
    bridgeLowFilter.Q.value = 1.3;
    const bridgeLowGain = ctx.createGain();
    bridgeLowGain.gain.value = 0;
    pinkSrc.connect(bridgeLowFilter).connect(bridgeLowGain).connect(master);

    // --- 耳畔风噪：双声道布朗噪声 → 低通 ---
    const brownSrc = makeSource(brown);
    const windFilter = ctx.createBiquadFilter();
    windFilter.type = 'lowpass';
    windFilter.frequency.value = 480;
    windFilter.Q.value = 0.4;
    const windGain = ctx.createGain();
    windGain.gain.value = 0;
    brownSrc.connect(windFilter).connect(windGain).connect(master);

    // --- 棘轮“哒哒”：点击循环 → 高通 → 增益 ---
    const clickSource = makeSource(clickBuf);
    const clickHP = ctx.createBiquadFilter();
    clickHP.type = 'highpass';
    clickHP.frequency.value = 1400;
    clickHP.Q.value = 0.7;
    const clickGain = ctx.createGain();
    clickGain.gain.value = 0;
    clickSource.connect(clickHP).connect(clickGain).connect(master);

    // --- 西支河水波：粉红噪声 → 带通 → 低通 → 慢速 LFO 起伏 → nearWater 增益 ---
    const waterSrc = makeSource(pink);
    const waterBP = ctx.createBiquadFilter();
    waterBP.type = 'bandpass';
    waterBP.frequency.value = 850;
    waterBP.Q.value = 0.55;
    const waterLP = ctx.createBiquadFilter();
    waterLP.type = 'lowpass';
    waterLP.frequency.value = 1500;
    const waterMod = ctx.createGain();
    waterMod.gain.value = 0.6;
    const waterGain = ctx.createGain();
    waterGain.gain.value = 0;
    waterSrc.connect(waterBP).connect(waterLP).connect(waterMod).connect(waterGain).connect(master);

    const waterLfo = ctx.createOscillator();
    waterLfo.type = 'sine';
    waterLfo.frequency.value = 0.17;
    const waterLfoGain = ctx.createGain();
    waterLfoGain.gain.value = 0.3;
    waterLfo.connect(waterLfoGain).connect(waterMod.gain);
    waterLfo.start(0);
    oscillators.push(waterLfo);

    // --- 街道走廊微风底噪：粉红噪声 → 低通 → 常驻低增益 + 缓慢 LFO 呼吸（随时间段调节） ---
    const afternoonMix = TIME_OF_DAY_MIX.afternoon;
    const breezeSrc = makeSource(pink);
    const breezeLP = ctx.createBiquadFilter();
    breezeLP.type = 'lowpass';
    breezeLP.frequency.value = afternoonMix.breezeCutoff;
    breezeLP.Q.value = 0.3;
    const breezeGain = ctx.createGain();
    breezeGain.gain.value = afternoonMix.breezeGain;
    breezeSrc.connect(breezeLP).connect(breezeGain).connect(master);

    const breezeLfo = ctx.createOscillator();
    breezeLfo.type = 'sine';
    breezeLfo.frequency.value = afternoonMix.breezeLfoRate;
    const breezeLfoGain = ctx.createGain();
    breezeLfoGain.gain.value = afternoonMix.breezeLfoDepth;
    breezeLfo.connect(breezeLfoGain).connect(breezeGain.gain);
    breezeLfo.start(0);
    oscillators.push(breezeLfo);

    // --- 树梢环境声总线：随车速平滑淡出，高速时让位给风噪 ---
    const ambienceGain = ctx.createGain();
    ambienceGain.gain.value = 1;
    ambienceGain.connect(master);

    // 梧桐蝉鸣：粉红噪声 → 高 Q 带通 ≈4.2 kHz → 快脉动(6.4 Hz) → 慢呼吸(0.19 Hz) → 电平
    const cicadaSrc = makeSource(pink);
    const cicadaBP = ctx.createBiquadFilter();
    cicadaBP.type = 'bandpass';
    cicadaBP.frequency.value = afternoonMix.cicadaFreq;
    cicadaBP.Q.value = afternoonMix.cicadaQ;
    const cicadaShimmer = ctx.createGain();
    cicadaShimmer.gain.value = 0.5;
    const cicadaSwell = ctx.createGain();
    cicadaSwell.gain.value = 0.62;
    const cicadaGain = ctx.createGain();
    cicadaGain.gain.value = 0;
    cicadaSrc
      .connect(cicadaBP)
      .connect(cicadaShimmer)
      .connect(cicadaSwell)
      .connect(cicadaGain)
      .connect(ambienceGain);

    const cicadaFastLfo = ctx.createOscillator();
    cicadaFastLfo.type = 'sine';
    cicadaFastLfo.frequency.value = 6.4;
    const cicadaFastDepth = ctx.createGain();
    cicadaFastDepth.gain.value = 0.38;
    cicadaFastLfo.connect(cicadaFastDepth).connect(cicadaShimmer.gain);
    cicadaFastLfo.start(0);
    oscillators.push(cicadaFastLfo);

    const cicadaSlowLfo = ctx.createOscillator();
    cicadaSlowLfo.type = 'sine';
    cicadaSlowLfo.frequency.value = 0.19;
    const cicadaSlowDepth = ctx.createGain();
    cicadaSlowDepth.gain.value = 0.3;
    cicadaSlowLfo.connect(cicadaSlowDepth).connect(cicadaSwell.gain);
    cicadaSlowLfo.start(0);
    oscillators.push(cicadaSlowLfo);

    // 暮色蟋蟀：4.4 kHz 正弦 → 27 Hz 脉冲颤动 → 0.31 Hz 缓慢起伏 → 电平
    const cricketOsc = ctx.createOscillator();
    cricketOsc.type = 'sine';
    cricketOsc.frequency.value = 4380;
    const cricketPulse = ctx.createGain();
    cricketPulse.gain.value = 0.5;
    const cricketSwell = ctx.createGain();
    cricketSwell.gain.value = 0.55;
    const cricketGain = ctx.createGain();
    cricketGain.gain.value = 0;
    cricketOsc.connect(cricketPulse).connect(cricketSwell).connect(cricketGain).connect(ambienceGain);
    cricketOsc.start(0);
    oscillators.push(cricketOsc);

    const cricketPulseLfo = ctx.createOscillator();
    cricketPulseLfo.type = 'sine';
    cricketPulseLfo.frequency.value = 27;
    const cricketPulseDepth = ctx.createGain();
    cricketPulseDepth.gain.value = 0.45;
    cricketPulseLfo.connect(cricketPulseDepth).connect(cricketPulse.gain);
    cricketPulseLfo.start(0);
    oscillators.push(cricketPulseLfo);

    const cricketSwellLfo = ctx.createOscillator();
    cricketSwellLfo.type = 'sine';
    cricketSwellLfo.frequency.value = 0.31;
    const cricketSwellDepth = ctx.createGain();
    cricketSwellDepth.gain.value = 0.28;
    cricketSwellLfo.connect(cricketSwellDepth).connect(cricketSwell.gain);
    cricketSwellLfo.start(0);
    oscillators.push(cricketSwellLfo);

    // 稀疏鸟鸣总线（电平由 applyState 按时段柔化）
    const chirpBus = ctx.createGain();
    chirpBus.gain.value = 1;
    chirpBus.connect(ambienceGain);

    // --- 车铃总线：经轻微压缩防止快速连击削波 ---
    const bellBus = ctx.createGain();
    bellBus.gain.value = 0.9;
    const bellComp = ctx.createDynamicsCompressor();
    bellComp.threshold.value = -12;
    bellComp.knee.value = 10;
    bellComp.ratio.value = 5;
    bellComp.attack.value = 0.003;
    bellComp.release.value = 0.12;
    bellBus.connect(bellComp).connect(master);

    this.graph = {
      master,
      bellBus,
      asphaltFilter,
      asphaltGain,
      bridgeFilter,
      bridgeGain,
      bridgeLowFilter,
      bridgeLowGain,
      windFilter,
      windGain,
      clickSource,
      clickGain,
      waterGain,
      breezeFilter: breezeLP,
      breezeGain,
      breezeLfo,
      breezeLfoGain,
      ambienceGain,
      cicadaFilter: cicadaBP,
      cicadaGain,
      cricketGain,
      chirpBus,
      pinkBuffer: pink,
      sources,
      oscillators,
    };

    this.startAmbienceScheduler();
  }

  /** 稀疏鸟鸣 + 暮色蛙鸣调度：按时段与近水程度概率触发，静音 / 未运行 / 页面隐藏时跳过 */
  private startAmbienceScheduler(): void {
    if (this.ambienceTimer !== null || typeof window === 'undefined') return;
    this.ambienceTimer = window.setInterval(() => {
      if (!this.ctx || !this.graph || this.failed) return;
      if (this.mutedFlag || this.ctx.state !== 'running') return;
      if (typeof document !== 'undefined' && document.hidden) return;
      const tod = this.state.timeOfDay ?? 'afternoon';
      const mix = TIME_OF_DAY_MIX[tod] ?? TIME_OF_DAY_MIX.afternoon;
      if (Math.random() < mix.birdProb) this.playBirdChirp();
      if (tod === 'dusk') {
        // 西支河畔蛙鸣：nearWater 权重控制出现频率（近水常见、远离时偶发）
        const water = this.currentWaterLevel();
        if (Math.random() < 0.04 + water * 0.42) this.playFrogCroak(water);
      }
    }, AMBIENCE_TICK_MS);
  }

  /** 当前 nearWater 归一化到 0–1 */
  private currentWaterLevel(): number {
    const nw = this.state.nearWater;
    if (typeof nw === 'boolean') return nw ? 1 : 0;
    return clamp(nw ?? 0, 0, 1);
  }

  /** 一次树梢鸟鸣：午后明亮多音节，黄昏/暮色更温软低缓 */
  private playBirdChirp(): void {
    if (!this.ctx || !this.graph || this.failed || this.mutedFlag) return;
    const ctx = this.ctx;
    const bus = this.graph.chirpBus;
    const tod = this.state.timeOfDay ?? 'afternoon';
    const bright = tod === 'afternoon';
    const warm = tod === 'golden';
    const notes = bright
      ? 2 + Math.floor(Math.random() * 3)
      : warm
        ? 2 + Math.floor(Math.random() * 2)
        : 1 + Math.floor(Math.random() * 2);
    const baseFreq = bright
      ? 2300 + Math.random() * 1500
      : warm
        ? 1750 + Math.random() * 850
        : 1550 + Math.random() * 650;
    const glide = bright
      ? 1.08 + Math.random() * 0.22
      : warm
        ? 0.94 + Math.random() * 0.18
        : 0.92 + Math.random() * 0.14;
    let t = ctx.currentTime + 0.03;
    for (let i = 0; i < notes; i++) {
      const dur = bright ? 0.055 + Math.random() * 0.06 : 0.07 + Math.random() * 0.06;
      const f0 = baseFreq * (0.92 + Math.random() * 0.18);
      const f1 = f0 * glide * (0.97 + Math.random() * 0.06);
      const peak = bright
        ? 0.012 + Math.random() * 0.012
        : warm
          ? 0.008 + Math.random() * 0.008
          : 0.005 + Math.random() * 0.005;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f0, t);
      osc.frequency.exponentialRampToValueAtTime(f1, t + dur);
      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, t);
      env.gain.linearRampToValueAtTime(peak, t + 0.012);
      env.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.03);
      osc.connect(env).connect(bus);
      osc.start(t);
      osc.stop(t + dur + 0.05);
      t += dur + (bright ? 0.04 : 0.065) + Math.random() * (bright ? 0.08 : 0.09);
    }
  }

  /**
   * 西支河畔远方蛙鸣：1–3 声短促“呱呱”脉冲，基频 195–275 Hz，
   * 经 ~560 Hz 喉部共振峰带通 + 低通柔化 + 22–34 Hz 脉冲调制，低音量走 ambienceGain。
   */
  private playFrogCroak(water = 0.5): void {
    if (!this.ctx || !this.graph || this.failed || this.mutedFlag) return;
    const ctx = this.ctx;
    const bus = this.graph.ambienceGain;
    const bursts = 1 + Math.floor(Math.random() * 3);
    const baseFreq = 195 + Math.random() * 80;
    const formantHz = 530 + Math.random() * 70;
    const level = 0.008 + clamp(water, 0, 1) * 0.009; // 0.008–0.017
    let t = ctx.currentTime + 0.02 + Math.random() * 0.05;
    for (let b = 0; b < bursts; b++) {
      const dur = 0.085 + Math.random() * 0.055;
      const f0 = baseFreq * (0.96 + Math.random() * 0.08);

      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(f0 * 0.93, t);
      osc.frequency.linearRampToValueAtTime(f0 * 1.07, t + dur * 0.45);
      osc.frequency.linearRampToValueAtTime(f0 * 0.97, t + dur);

      const formant = ctx.createBiquadFilter();
      formant.type = 'bandpass';
      formant.frequency.setValueAtTime(formantHz, t);
      formant.Q.value = 2.6 + Math.random() * 0.8;

      const warmLP = ctx.createBiquadFilter();
      warmLP.type = 'lowpass';
      warmLP.frequency.value = 1150;
      warmLP.Q.value = 0.5;

      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, t);
      env.gain.linearRampToValueAtTime(level, t + 0.012);
      env.gain.setValueAtTime(level * 0.86, t + dur * 0.72);
      env.gain.exponentialRampToValueAtTime(0.0001, t + dur);

      const pulse = ctx.createGain();
      pulse.gain.value = 0.52;
      const lfo = ctx.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.value = 22 + Math.random() * 12;
      const lfoDepth = ctx.createGain();
      lfoDepth.gain.value = 0.46;
      lfo.connect(lfoDepth).connect(pulse.gain);

      osc.connect(formant).connect(warmLP).connect(env).connect(pulse).connect(bus);
      osc.start(t);
      osc.stop(t + dur + 0.04);
      lfo.start(t);
      lfo.stop(t + dur + 0.04);
      t += dur + 0.05 + Math.random() * 0.06;
    }
  }

  /**
   * 西支河大桥伸缩缝“咚-哒”双轮闷响：
   * 真实自行车过伸缩缝时前轮先压缝，后轮约一个轴距（1.05 m）后跟进（延迟 = 轴距 / 车速，0.06–0.32 s），
   * 每次压缝 = 低频车身闷响 + 清脆胎面拍击 + 低通路面闷响，随车速柔和缩放。
   */
  private triggerBridgeJoint(speed: number): void {
    if (!this.ctx || !this.graph || this.failed || this.mutedFlag) return;
    const ctx = this.ctx;
    const t0 = ctx.currentTime + 0.005;
    const amp = 0.045 + 0.105 * clamp(speed / 9, 0, 1);
    const rearDelay = clamp(WHEELBASE_M / Math.max(speed, 0.6), 0.06, 0.32);
    // 前轮：基准音高与力度；后轮：略低沉、略柔和
    this.triggerWheelThump(t0, amp, 1);
    this.triggerWheelThump(t0 + rearDelay, amp * 0.88, 0.94);
  }

  /** 单只车轮压过伸缩缝的一次闷响：低频车身“咚” + 清脆胎面“哒” + 低通路面闷响 */
  private triggerWheelThump(at: number, amp: number, pitchScale: number): void {
    if (!this.ctx || !this.graph) return;
    const ctx = this.ctx;
    const master = this.graph.master;
    const t0 = Math.max(at, ctx.currentTime + 0.001);

    // 低频车身/车架闷响
    const body = ctx.createOscillator();
    body.type = 'sine';
    body.frequency.setValueAtTime((70 + Math.random() * 10) * pitchScale, t0);
    body.frequency.exponentialRampToValueAtTime(38 * pitchScale, t0 + 0.09);
    const bodyEnv = ctx.createGain();
    bodyEnv.gain.setValueAtTime(0.0001, t0);
    bodyEnv.gain.linearRampToValueAtTime(amp, t0 + 0.006);
    bodyEnv.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.16);
    body.connect(bodyEnv).connect(master);
    body.start(t0);
    body.stop(t0 + 0.2);

    // 清脆胎面拍击（伸缩缝钢板）
    const slap = ctx.createBufferSource();
    slap.buffer = this.graph.pinkBuffer;
    const slapBP = ctx.createBiquadFilter();
    slapBP.type = 'bandpass';
    slapBP.frequency.value = 880 + Math.random() * 240;
    slapBP.Q.value = 1.05;
    const slapEnv = ctx.createGain();
    slapEnv.gain.setValueAtTime(0.0001, t0);
    slapEnv.gain.linearRampToValueAtTime(amp * 0.5, t0 + 0.003);
    slapEnv.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.042);
    slap.connect(slapBP).connect(slapEnv).connect(master);
    slap.start(t0, Math.random() * 2);
    slap.stop(t0 + 0.08);

    // 低通路面闷响
    const tick = ctx.createBufferSource();
    tick.buffer = this.graph.pinkBuffer;
    const tickBP = ctx.createBiquadFilter();
    tickBP.type = 'bandpass';
    tickBP.frequency.value = 235;
    tickBP.Q.value = 1.1;
    const tickEnv = ctx.createGain();
    tickEnv.gain.setValueAtTime(0.0001, t0);
    tickEnv.gain.linearRampToValueAtTime(amp * 0.55, t0 + 0.004);
    tickEnv.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.065);
    tick.connect(tickBP).connect(tickEnv).connect(master);
    tick.start(t0, Math.random() * 2);
    tick.stop(t0 + 0.11);
  }

  private applyMaster(immediate: boolean): void {
    if (!this.ctx || !this.graph) return;
    const target = this.mutedFlag ? 0 : this.volume;
    const tau = immediate ? 0.04 : 0.07;
    this.graph.master.gain.setTargetAtTime(target, this.ctx.currentTime, tau);
  }

  private applyState(immediate: boolean): void {
    if (!this.ctx || !this.graph) return;
    const g = this.graph;
    const now = this.ctx.currentTime;
    const tc = immediate ? 0.02 : 0.09;
    const set = (param: AudioParam, value: number, tau = tc): void => {
      param.setTargetAtTime(value, now, tau);
    };

    const st = this.state;
    const speed = Math.max(0, Number.isFinite(st.speed) ? st.speed : 0);
    const speedT = clamp(speed / 12, 0, 1);
    const bridge = st.surface === 'bridge';
    const roadLevel = clamp(speed / 14, 0, 1);
    const tod: TimeOfDay = isValidTimeOfDay(st.timeOfDay) ? st.timeOfDay : 'afternoon';
    const mix = TIME_OF_DAY_MIX[tod];

    // 轮胎滚阻路噪：320–900 Hz 动态扫频；桥面更硬更亮，并压低沥青支路
    const asphaltFreq = 320 + speedT * (900 - 320);
    set(g.asphaltFilter.frequency, asphaltFreq, 0.12);
    set(g.asphaltGain.gain, roadLevel * 0.2 * (bridge ? 0.22 : 1), 0.12);
    // 桥面：更高 Q、更窄的混凝土胎噪带 + 低频桥板共振腔
    set(g.bridgeFilter.frequency, 520 + speedT * 1250, 0.12);
    set(g.bridgeFilter.Q, 3.1, 0.2);
    set(g.bridgeGain.gain, roadLevel * 0.15 * (bridge ? 1 : 0), 0.12);
    set(g.bridgeLowFilter.frequency, 104 + speedT * 46, 0.16);
    set(g.bridgeLowGain.gain, roadLevel * 0.13 * (bridge ? 1 : 0), 0.12);

    // 耳畔风噪：max(0, speed - 3.5)² 平滑拉升
    const over = Math.max(0, speed - 3.5);
    const windTarget = Math.min(0.34, over * over * 0.006);
    set(g.windGain.gain, windTarget, 0.16);
    set(g.windFilter.frequency, 420 + clamp(over / 8, 0, 1) * 900, 0.16);

    // 树梢环境声：骑行加速时整体让位给风噪
    const ambienceAtt = clamp(1 - speed / 11, 0.12, 1);
    set(g.ambienceGain.gain, ambienceAtt, 0.3);

    // 时段氛围：午后蝉鸣最盛；黄昏蝉声柔化 + 暖风呼吸；暮色蝉/鸟渐歇、蟋蟀淡入
    set(g.cicadaFilter.frequency, mix.cicadaFreq, 0.8);
    set(g.cicadaFilter.Q, mix.cicadaQ, 0.8);
    set(g.cicadaGain.gain, mix.cicadaLevel, 0.4);
    const cricketLevel = mix.cricketLevel * (speed < 1 ? 1 : 0.85);
    set(g.cricketGain.gain, cricketLevel, 0.6);
    set(g.chirpBus.gain, mix.chirpLevel, 0.4);
    set(g.breezeGain.gain, mix.breezeGain, 0.8);
    set(g.breezeFilter.frequency, mix.breezeCutoff, 0.9);
    set(g.breezeLfo.frequency, mix.breezeLfoRate, 0.9);
    set(g.breezeLfoGain.gain, mix.breezeLfoDepth, 0.9);

    // 棘轮滑行声：速度 > 1.8 m/s 且滑行时，按车轮 RPM 播放点击循环
    const coasting = st.isCoasting && speed > 1.8;
    const coastGain = coasting
      ? 0.05 + 0.06 * Math.sqrt(clamp((speed - 1.8) / 6.5, 0, 1))
      : 0;
    set(g.clickGain.gain, coastGain, coasting ? 0.03 : 0.05);
    const clicksPerSec = (speed / WHEEL_CIRCUMFERENCE) * CLICKS_PER_WHEEL_REV;
    const playbackRate = clamp(clicksPerSec / CLICK_TRAIN_RATE, 0.35, 2.4);
    set(g.clickSource.playbackRate, coasting ? playbackRate : 1, 0.04);

    // 西支河水声：nearWater 平滑淡入
    const nearWater = this.currentWaterLevel();
    set(g.waterGain.gain, nearWater * 0.065, 0.35);

    // 西支河大桥伸缩缝：桥面上按行驶距离周期性触发“咚-哒”双轮闷响（随车速缩放）
    if (bridge && speed > 0.6) {
      const dt =
        this.lastStateTime >= 0
          ? clamp(now - this.lastStateTime, 0, 0.25)
          : 0;
      this.bridgeJointDistance += speed * dt;
      if (this.bridgeJointDistance >= BRIDGE_JOINT_SPACING_M) {
        this.bridgeJointDistance -= BRIDGE_JOINT_SPACING_M;
        this.triggerBridgeJoint(speed);
      }
    } else {
      this.bridgeJointDistance = 0;
    }
    this.lastStateTime = now;

    if (this.mutedFlag) return;
    this.lastApplyTime = now;
  }

  /**
   * 每帧调用：传入当前骑行状态。未解锁 / 无头模式下安全无操作（无头模式零分配直接返回）。
   * 省略 `state.timeOfDay` 时保留先前通过 `setTimeOfDay()` 或 `update()` 设置的时段。
   * 音频参数更新内部节流到约 30 Hz，避免过密调度。
   */
  update(state: SoundscapeState, _dt?: number): void {
    if (this.disabled) return;
    const speed = Math.max(0, Number.isFinite(state.speed) ? state.speed : 0);
    let nearWater: number | boolean = state.nearWater ?? 0;
    if (typeof nearWater === 'boolean') {
      nearWater = nearWater ? 1 : 0;
    } else {
      nearWater = clamp(nearWater, 0, 1);
    }
    this.state.speed = speed;
    this.state.isCoasting = !!state.isCoasting;
    this.state.surface = state.surface ?? 'asphalt';
    this.state.nearWater = nearWater;
    if (isValidTimeOfDay(state.timeOfDay)) {
      this.state.timeOfDay = state.timeOfDay;
    }

    if (!this.enabled || !this.unlocked || !this.ctx) return;
    const now = this.ctx.currentTime;
    if (this.lastApplyTime >= 0 && now - this.lastApplyTime < 0.032) return;
    this.lastApplyTime = now;
    this.applyState(false);
  }

  /** 切换时段氛围（'afternoon' | 'golden' | 'dusk'）；已解锁时平滑应用混音 */
  setTimeOfDay(timeOfDay: TimeOfDay): void {
    if (!isValidTimeOfDay(timeOfDay)) return;
    if (this.state.timeOfDay === timeOfDay) return;
    this.state.timeOfDay = timeOfDay;
    if (this.disabled || !this.enabled || !this.unlocked || !this.ctx || !this.graph) {
      return;
    }
    this.lastApplyTime = -1;
    this.applyState(false);
  }

  /** 当前时段氛围预设 */
  getTimeOfDay(): TimeOfDay {
    return isValidTimeOfDay(this.state.timeOfDay) ? this.state.timeOfDay : 'afternoon';
  }

  /** 一键静音 / 取消静音（平滑过渡） */
  setMuted(muted: boolean): void {
    this.mutedFlag = !!muted;
    if (this.disabled || !this.enabled || !this.unlocked || !this.ctx || !this.graph) {
      return;
    }
    const now = this.ctx.currentTime;
    const target = this.mutedFlag ? 0 : this.volume;
    this.graph.master.gain.setTargetAtTime(target, now, 0.045);
    if (!this.mutedFlag) {
      this.lastApplyTime = -1;
      this.applyState(false);
    }
  }

  /** 设置总音量（0–1） */
  setVolume(volume: number): void {
    this.volume = clamp(volume, 0, 1);
    if (this.disabled || !this.enabled || !this.unlocked || !this.ctx || !this.graph) {
      return;
    }
    if (!this.mutedFlag) {
      this.graph.master.gain.setTargetAtTime(
        this.volume,
        this.ctx.currentTime,
        0.06,
      );
    }
  }

  /**
   * 黄铜车铃：三泛音金属加法合成（1318 / 2637 / 3890 Hz 指数衰减）
   * + 主分音/二泛音的微失谐双泛音颤动（黄铜铃碗 shimmer）
   * + ~6 ms 轻击瞬态（铃锤敲击质感），并带连击收敛与总线压缩防止削波。
   * 空格键默认调用；也可手动触发。未解锁 / 无头模式下安全无操作。
   */
  triggerBell(): void {
    if (this.disabled || !this.enabled || !this.unlocked || !this.ctx || !this.graph) {
      return;
    }
    const ctx = this.ctx;
    const t0 = ctx.currentTime + 0.004;
    // 极短间隔连击时略微收敛音量，避免叠加削波
    const rapid = this.lastBellAt >= 0 && t0 - this.lastBellAt < 0.09;
    const trim = rapid ? 0.72 : 1;
    this.lastBellAt = t0;

    const bus = this.graph.bellBus;
    // [频率 Hz, 幅度, 衰减时长 s, 失谐音分]
    const partials: Array<[number, number, number, number]> = [
      [1318, 0.36, 1.05, 0],
      [2637, 0.18, 0.68, 3],
      [3890, 0.1, 0.46, -4],
    ];
    for (let i = 0; i < partials.length; i++) {
      const [freq, amp, decay, detune] = partials[i];
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = freq;
      osc.detune.value = detune;
      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, t0);
      env.gain.linearRampToValueAtTime(amp * trim, t0 + 0.004);
      env.gain.exponentialRampToValueAtTime(0.0001, t0 + decay);
      osc.connect(env).connect(bus);
      osc.start(t0);
      osc.stop(t0 + decay + 0.06);

      // 主分音与二泛音叠加一对近频微失谐分音，产生温暖缓慢的拍频 shimmer
      if (i < 2) {
        const beatCents = (i === 0 ? 7 : -6) * (Math.random() < 0.5 ? 1 : -1);
        const twin = ctx.createOscillator();
        twin.type = 'sine';
        twin.frequency.value = freq;
        twin.detune.value = detune + beatCents;
        const twinEnv = ctx.createGain();
        const twinAmp = amp * (i === 0 ? 0.34 : 0.3) * trim;
        const twinDecay = decay * 1.12;
        twinEnv.gain.setValueAtTime(0.0001, t0);
        twinEnv.gain.linearRampToValueAtTime(twinAmp, t0 + 0.006);
        twinEnv.gain.exponentialRampToValueAtTime(0.0001, t0 + twinDecay);
        twin.connect(twinEnv).connect(bus);
        twin.start(t0);
        twin.stop(t0 + twinDecay + 0.06);
      }
    }

    // 黄铜铃锤轻击瞬态：~6 ms 带通滤波噪声“嗒”，赋予真实机械击打感
    const strike = ctx.createBufferSource();
    strike.buffer = this.graph.pinkBuffer;
    const strikeBP = ctx.createBiquadFilter();
    strikeBP.type = 'bandpass';
    strikeBP.frequency.value = 3100;
    strikeBP.Q.value = 1.2;
    const strikeEnv = ctx.createGain();
    strikeEnv.gain.setValueAtTime(0.0001, t0);
    strikeEnv.gain.linearRampToValueAtTime(0.16 * trim, t0 + 0.0015);
    strikeEnv.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.007);
    strike.connect(strikeBP).connect(strikeEnv).connect(bus);
    strike.start(t0, Math.random() * 2);
    strike.stop(t0 + 0.02);
  }

  /** 释放全部音频节点与监听器（无头模式下直接返回） */
  dispose(): void {
    if (this.disabled) return;
    if (typeof window !== 'undefined') {
      window.removeEventListener('pointerdown', this.onPointerDown);
      window.removeEventListener('keydown', this.onKeyDown);
    }
    if (this.ambienceTimer !== null && typeof window !== 'undefined') {
      window.clearInterval(this.ambienceTimer);
    }
    this.ambienceTimer = null;
    this.lastStateTime = -1;
    this.lastBellAt = -1;
    this.bridgeJointDistance = 0;
    if (this.graph) {
      for (const src of this.graph.sources) {
        try {
          src.stop();
        } catch {
          /* 已停止 */
        }
        try {
          src.disconnect();
        } catch {
          /* ignore */
        }
      }
      for (const osc of this.graph.oscillators) {
        try {
          osc.stop();
        } catch {
          /* 已停止 */
        }
        try {
          osc.disconnect();
        } catch {
          /* ignore */
        }
      }
      try {
        this.graph.master.disconnect();
      } catch {
        /* ignore */
      }
      this.graph = null;
    }
    if (this.ctx) {
      try {
        void this.ctx.close();
      } catch {
        /* ignore */
      }
      this.ctx = null;
    }
    this.unlocked = false;
    this.unlockPromise = null;
    this.resumePromise = null;
  }
}

/** 工厂函数：创建骑行声景实例 */
export function createSoundscape(options: SoundscapeOptions = {}): Soundscape {
  return new Soundscape(options);
}

/** 导出常量，便于外部 UI / 调试页展示 */
export const SOUNDSCAPE_BUDGET = {
  wheelCircumference: WHEEL_CIRCUMFERENCE,
  clicksPerWheelRev: CLICKS_PER_WHEEL_REV,
  clickFrequencyHz: 2400,
  clickTrainBaseRate: CLICK_TRAIN_RATE,
  bellPartialsHz: [1318, 2637, 3890] as const,
  asphaltBandHz: [320, 900] as const,
  windThresholdMs: 3.5,
  coastingThresholdMs: 1.8,
  maxCountdown: MAX_COUNTDOWN,
} as const;
