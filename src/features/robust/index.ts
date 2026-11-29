export { verifyPlan, verifyDocument, buildAndVerifyTightened, sampleWitness, instantiate, nominalPoint } from './lib/service';
export { buildCommands, conservativeEnvelope, envelopePeak, instantiate as instantiatePlan, evalAffine } from './lib/timing';
export { verifyConcurrency, verifyLegibility, peakAtPoint, buildDomain, domainFeasible } from './lib/verify';
export { tightenPlan } from './lib/tighten';
export { RobustPanel } from './ui/RobustPanel';
export { WitnessPlayer } from './ui/WitnessPlayer';
export { useRobustVerification } from './model/useRobustVerification';
