/**
 * RunnerDiet / PR-Guard — Public ESM API
 * 100% deterministic GitHub Actions cost & hygiene analyzer.
 */

export { parseYaml, parseScalar, stripInlineComment, YamlParseError } from './yaml-parser.mjs';
export {
  RATES_2026_USD_PER_MIN,
  STORAGE_USD_PER_GB_DAY,
  DEFAULT_COST_ASSUMPTIONS,
  classifyRunner,
  getRatePerMinute,
  expandJobMatrix,
  estimateWorkflowCost,
  roundUsd,
} from './pricing.mjs';
export { RULE_CATALOG, DEFAULT_RULE_OPTIONS, evaluateRules } from './rules.mjs';
export { generateWorkflowPatch, createUnifiedDiff } from './patcher.mjs';
export {
  discoverWorkflowFiles,
  analyzeWorkflowContent,
  analyzePaths,
  aggregateTotals,
  evaluatePolicy,
} from './analyzer.mjs';
export {
  PR_COMMENT_MARKER,
  formatText,
  formatJson,
  formatMarkdown,
  formatPrComment,
  formatDiff,
} from './formatter.mjs';
