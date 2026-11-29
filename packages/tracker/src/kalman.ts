/**
 * Constant-velocity Kalman filter in x and y, state [p, v] per axis (mm, mm/s).
 * With an isotropic measurement noise the two axes are independent, so it runs as two 2-state filters.
 *
 * Process noise: continuous white-noise acceleration, Q = q [[dt^3/3, dt^2/2], [dt^2/2, dt]],
 * q = accelSigma^2 * 1 s. accelSigma 1.5 m/s^2 covers people starting, stopping and turning
 * (walking accelerations are roughly 0.5-1.5 m/s^2; assumption, not measured).
 * Measurement noise: sigma = hypot(60 mm, 1 % of range): the cluster centre moves with which part of
 * the torso is visible and with body sway, well above the 20 mm range noise (60 mm is a judgement,
 * checked against the simulator in test/tracker.test.ts, NOT measured on the sensor).
 * Variable dt: F and Q are built from each scan's own dt. A missed scan is a predict with no update.
 */
export interface Axis {
  p: number;
  v: number;
  pp: number;
  pv: number;
  vv: number;
}

export class CVKalman {
  ax: Axis;
  ay: Axis;

  constructor(x: number, y: number, posVar: number, velVar: number, private readonly q: number) {
    this.ax = { p: x, v: 0, pp: posVar, pv: 0, vv: velVar };
    this.ay = { p: y, v: 0, pp: posVar, pv: 0, vv: velVar };
  }

  predict(dtS: number): void {
    this.ax = predictAxis(this.ax, dtS, this.q);
    this.ay = predictAxis(this.ay, dtS, this.q);
  }

  update(x: number, y: number, r: number): void {
    this.ax = updateAxis(this.ax, x, r);
    this.ay = updateAxis(this.ay, y, r);
  }

  get x(): number { return this.ax.p; }
  get y(): number { return this.ay.p; }
  get vx(): number { return this.ax.v; }
  get vy(): number { return this.ay.v; }
  get posVar(): number { return this.ax.pp + this.ay.pp; }
}

function predictAxis(a: Axis, dt: number, q: number): Axis {
  const pp = a.pp + 2 * dt * a.pv + dt * dt * a.vv + (q * dt ** 3) / 3;
  const pv = a.pv + dt * a.vv + (q * dt ** 2) / 2;
  const vv = a.vv + q * dt;
  return { p: a.p + dt * a.v, v: a.v, pp, pv, vv };
}

function updateAxis(a: Axis, z: number, r: number): Axis {
  const s = a.pp + r;
  const kp = a.pp / s;
  const kv = a.pv / s;
  const innov = z - a.p;
  return {
    p: a.p + kp * innov,
    v: a.v + kv * innov,
    pp: (1 - kp) * a.pp,
    pv: (1 - kp) * a.pv,
    vv: a.vv - kv * a.pv,
  };
}
