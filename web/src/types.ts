/* The shape of the game data (exported by web/export_world.py) and of the
 * records the engine hands to the screen. Field names match the data files.
 */

/** One tyre compound. Times are seconds per lap against the reference tyre. */
export interface Compound {
  code: string;
  offset_s: number;
  deg_s_per_lap: number;
  cliff_lap: number;
  cliff_s_per_lap2: number;
  wet?: boolean;
}

/** A team's car and crew. The car attributes named in a track's weights (low_speed, straight, ...) are numbers from 0 to 1. */
export interface Team {
  name: string;
  car_scale_s: number;
  tyre_kindness: number;
  reliability: number;
  pit_crew: number;
  crew_cohesion?: number;
  [carAttribute: string]: number | string | undefined;
}

export interface Driver {
  code: string;
  num: number;
  team: Team;
  pace: number;
  consistency: number;
  tyre_mgmt: number;
  racecraft: number;
  aggression: number;
  player: boolean;
  /** sixth sense, 0-100 (play option) */
  sense?: number;
}

export interface Track {
  name?: string;
  length_m: number;
  laps: number;
  base_lap_s: number;
  pit_loss_s: number;
  pit_loss_sc_factor: number;
  overtake_difficulty: number;
  drs_zones: number;
  sc_prob_per_lap: number;
  weights: Record<string, number>;
  tyre_severity: number;
  fuel_start_kg: number;
  fuel_burn_kg_per_lap: number;
  fuel_effect_s_per_kg: number;
  crash_share_of_errors: number;
  first_lap_crash_factor: number;
  sc_prob_after_crash: number;
  sc_prob_after_failure: number;
  first_lap_sc_factor: number;
  collision_prob: number;
  id?: string;
  note?: string;
  path?: string;
  rain_chance?: number;
  /** 0 = smooth, 1 = very bumpy with high kerbs (set-up model) */
  bumps?: number;
  /** 0 = cool, 1 = very hot (set-up model) */
  heat?: number;
}

/** A running mode: seconds per lap, tyre wear multiplier, battery change per lap. */
export interface Mode {
  pace_s: number;
  wear: number;
  energy: number;
}

export interface WetCurves {
  slick_k: number; slick_p: number;
  inter_min: number; inter_k: number; inter_mid: number; inter_p: number;
  wet_min: number; wet_k: number; wet_p: number;
  risk_slick: number; risk_inter: number; risk_wet: number;
}

export interface WeatherOptions {
  rain_chance: number;
  start_wet: number;
  second_shower: number;
  false_alarm: number;
  dur_min_s: number;
  dur_max_s: number;
  peak_min: number;
  peak_max: number;
  ramp_up_s: number;
  ramp_down_s: number;
  wet_tau_s: number;
  dry_s: number;
  look_ahead: number;
  read_sigma: number;
  call_sigma: number;
  call_prob: number;
  to_wet_s: number;
  to_dry_s: number;
  swap_wet_s: number;
  dry_rain_max: number;
  rain_tyre_dry_wear: number;
  curves?: Partial<WetCurves>;
  /** the start screen's "more rain" switch */
  rain_factor?: number;
}

/** Every number of the race model. All are per lap of the reference track. */
export interface Model {
  car_scale_s: number;
  driver_pace_ref: number;
  driver_pace_s_per_point: number;
  team_race_sigma_s: number;
  driver_race_sigma_s: number;
  quali_sigma_factor: number;
  lap_sigma_base_s: number;
  lap_sigma_s_per_point: number;
  error_base: number;
  error_per_consistency_point: number;
  error_per_aggression_point: number;
  error_loss_min_s: number;
  error_loss_max_s: number;
  disruption_prob?: number;
  disruption_min_s: number;
  disruption_mean_s: number;
  wear_norm: number;
  race_tyre_sigma?: number;
  outlap_cold_s: number;
  second_lap_cold_s: number;
  standing_start_s: number;
  start_margin_sigma: number | null;
  start_launch_shift: Record<string, number>;
  manage_max_s: number;
  manage_gain: number;
  manage_gap_behind_s: number;
  manage_gap_ahead_s: number;
  manage_wear_saving: number;
  manage_step_s: number;
  overtake_base: number;
  overtake_per_s: number;
  overtake_threshold_base_s: number;
  overtake_threshold_per_difficulty_s: number;
  overtake_drs_bonus: number;
  overtake_racecraft: number;
  overtake_min: number;
  overtake_max: number;
  dirty_air_gap_s: number;
  dirty_air_wear: number;
  dirty_air_loss_s: number;
  sc_laps_weights: Record<string, number>;
  sc_pace_factor: number;
  sc_catchup_factor: number;
  sc_queue_gap_m: number;
  pit_stationary_base_s: number;
  pit_crew_spread_s: number;
  pit_sigma_s: number;
  pit_fumble_prob: number;
  pit_fumble_min_s: number;
  pit_fumble_mean_s: number;
  pit_holdup_prob: number;
  pit_holdup_min_s: number;
  pit_holdup_mean_s: number;
  plan_noise_s: number;
  stint_margin_laps: number;
  plan_start_cost_s: Record<string, number>;
  plan_stop_cost_s: number;
  sc_stop_cost_s: number;
  sc_stop_min_laps_left: number;
  fast_stop_gain_s: number;
  fast_stop_risk_factor: number;
  lunge_bonus: number;
  lunge_crash_prob: number;
  lunge_lockup_prob: number;
  tyre_set_sigma?: number;
  crew_model?: boolean;
  /** rain, forecast and rain tyres (play option; absent in the calibrated simulator) */
  weather?: WeatherOptions;
  ref_lap_s?: number;
  ref_length_m?: number;
}

export interface World {
  track: Track;
  tracks: Track[];
  compounds: Record<string, Compound>;
  teams: Record<string, Team>;
  drivers: Driver[];
  model: Model;
  modes: Record<string, Mode>;
}

/** The data file before makeWorld links drivers to their teams. */
export interface RawWorld {
  track: Track;
  tracks?: Track[];
  compounds: Record<string, Omit<Compound, "code">>;
  teams: Record<string, Omit<Team, "name">>;
  drivers: (Omit<Driver, "team" | "player"> & { team: string; player?: boolean })[];
  model: Model;
  modes: Record<string, Mode>;
}

/** A planned stop: [lap, compound]. */
export type Stop = [number, string];
/** A race plan: the starting compound, then the stops. */
export type Plan = [string, ...Stop[]];

/** One finished lap: code, team, lap, time, compound, tyre age, stint, pitted at the end, safety car, clock, out-lap. */
export type LapRow = [string, string, number, number, string, number, number, boolean, boolean, number, boolean];

export type ForecastItem =
  | { kind: "coming"; eta: number; prob: number; peak: number; dur: number }
  | { kind: "raining"; left: number };

export interface OutlookStep { min: number; rain: number; prob: number; wet: number; tyre: string }

export interface CrewOdds { safeErr: number; fastErr: number; fastGain: number; skill: number; cohesion: number | null; holdup: number }

export interface PassChance { ahead: string; base: number; lunge: number; crash: number; lock: number }

/** A team order in force: the other car's code and the lap it lapses. */
export interface TeamOrder { code: string; until: number }
