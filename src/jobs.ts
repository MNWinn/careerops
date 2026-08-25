/**
 * Backward-compatible public exports for fixture and Greenhouse job helpers.
 * Connector-specific implementations live under src/connectors/.
 */

export {
  extractSkills,
  htmlToText,
  inferCountry,
  looksRemote,
  normalizeFixtureJob,
  sourceRecordForJob,
} from "./job-normalization.js";
export {
  fetchGreenhouseBoard,
  greenhouseBoardRequest,
  greenhouseConnector,
  greenhouseRawJobs,
  greenhouseSourceKey,
  normalizeGreenhouseBoard,
  parseGreenhouseSourceKey,
  validateGreenhouseBoardToken,
  validateGreenhouseJobId,
  validateGreenhouseSourceConfig,
} from "./connectors/greenhouse.js";
