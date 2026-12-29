import { describe, expect, it } from 'vitest';
import {
  CANDIDATE_RELEASE_MAJORS,
  candidateWireVersionForBundle,
  isCandidateWireVersion,
} from '../../src/training-agent/candidate-wire-version.js';
import { trainingAgentCandidateVersion } from '../../src/training-agent/candidate-version.js';

/** The trusted storyboard process: test runtime with candidate mode on. */
const trustedEnv = { NODE_ENV: 'test', ADCP_STORYBOARD_CANDIDATE_VERSION_MODE: '1' };

describe('storyboard candidate wire version', () => {
  it('covers the 3.x line and the 4.x line main cuts from', () => {
    expect(CANDIDATE_RELEASE_MAJORS).toEqual([3, 4]);
  });

  it.each([
    // 3.x: unchanged behaviour.
    ['3.3.0-beta.1', '3.3-beta.1'],
    ['3.3.0-rc.3', '3.3-rc.3'],
    ['3.3.0', '3.3'],
    ['3.3.1', '3.3'],
    // 4.x: the first beta cut, release candidates, GA and later 4.x releases.
    ['4.0.0-beta.0', '4.0-beta.0'],
    ['4.0.0-beta.12', '4.0-beta.12'],
    ['4.0.0-rc.0', '4.0-rc.0'],
    ['4.0.0-rc.4', '4.0-rc.4'],
    ['4.0.0', '4.0'],
    ['4.0.3', '4.0'],
    ['4.1.0-beta.2', '4.1-beta.2'],
    ['4.2.7', '4.2'],
  ])('derives %s -> %s', (bundle, wire) => {
    expect(candidateWireVersionForBundle(bundle)).toBe(wire);
    expect(isCandidateWireVersion(wire)).toBe(true);
  });

  it.each([
    '2.5.3', // pre-3.0 lines are never served as a candidate
    '5.0.0-beta.0', // a new major is opted in deliberately
    '4.0', // already a wire value, not a bundle version
    '4.0.0-alpha.1', // only beta and rc checkpoints are cut
    '4.0.0-beta', // checkpoint number required
    '4.0.0-beta.0+build.1',
    'latest',
    '',
  ])('rejects bundle version %j', bundle => {
    expect(candidateWireVersionForBundle(bundle)).toBeUndefined();
  });

  it.each([
    '2.5', '5.0', '5.0-beta.0', '4', '4.0.0', '4.0.0-beta.0', '4.0-beta', '4.0-alpha.1', 'v4.0', ' 4.0', undefined,
  ])('rejects wire value %j', wire => {
    expect(isCandidateWireVersion(wire)).toBe(false);
  });

  it.each(['3.3-beta.1', '3.3', '4.0-beta.0', '4.0-rc.1', '4.0', '4.1'])(
    'accepts %s as the trusted candidate only in candidate mode',
    version => {
      const config = { ...trustedEnv, ADCP_TRAINING_CANDIDATE_VERSION: version };
      expect(trainingAgentCandidateVersion(config)).toBe(version);
      ['production', 'development', undefined].forEach(nodeEnv => {
        expect(trainingAgentCandidateVersion({ ...config, NODE_ENV: nodeEnv })).toBeUndefined();
      });
      expect(trainingAgentCandidateVersion({ ...config, ADCP_STORYBOARD_CANDIDATE_VERSION_MODE: '0' })).toBeUndefined();
      expect(trainingAgentCandidateVersion({ ...config, ADCP_STORYBOARD_CANDIDATE_VERSION_MODE: undefined })).toBeUndefined();
    },
  );

  it.each(['4.0.0-beta.0', '4.0-beta', '5.0-beta.0', '2.5'])('ignores an unsupported candidate %j', version => {
    expect(trainingAgentCandidateVersion({ ...trustedEnv, ADCP_TRAINING_CANDIDATE_VERSION: version })).toBeUndefined();
  });
});
