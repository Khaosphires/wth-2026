export { ScanSimulator, scanSequence, DEFAULT_SIM, type Disc, type World, type ScanSimOptions, type PeopleAt } from './scan-sim.js';
export {
  randomRoom, randomTrajectory, randomFreePoint, randomWalker, randomDwellS, walk, truthAt, trajectoryEndMs,
  peopleFromTrajectory, rect, type Trajectory, type TruthSample, type RoomSpec, type Leg, type WalkerParams,
} from './trajectories.js';
export { routineDays, ROUTINE_PLACES, type Routine } from './routine.js';
export { makeRng, type Rng } from '../rng.js';
