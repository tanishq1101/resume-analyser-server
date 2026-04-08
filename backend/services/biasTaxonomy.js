/**
 * Bias taxonomy used by the AI analysis pipeline.
 * Matches the Python BIAS_TAXONOMY list.
 */

const BIAS_TAXONOMY_VERSION = '1.0.0';

const BIAS_TAXONOMY = [
  'Gender-coded language',
  'Age discrimination',
  'Racial / ethnic bias',
  'Disability bias',
  'Socioeconomic bias',
  'Educational credential bias',
  'Cultural fit language',
  'Nationality / citizenship bias',
  'Religious bias',
  'Physical appearance bias',
];

const BIAS_TAXONOMY_SET = new Set(BIAS_TAXONOMY);

const TAXONOMY_PROMPT_BLOCK = BIAS_TAXONOMY.map((c, i) => `${i + 1}. ${c}`).join('\n');

module.exports = {
  BIAS_TAXONOMY_VERSION,
  BIAS_TAXONOMY,
  BIAS_TAXONOMY_SET,
  TAXONOMY_PROMPT_BLOCK,
};
