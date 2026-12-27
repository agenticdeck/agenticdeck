/** `job-chain` at the size and zoom of the feature clips: material for the hero video, not a page asset. */
import { jobChainScene } from './job-chain.mjs';

export default jobChainScene({
  name: 'job-chain-wide',
  page: { width: 1920, height: 1080, zoom: 1.5 },
  parked: { x: 800, y: 560 },
  rest: { x: 1130, y: 600 },
});
