import { expect, it } from "vitest";
import { voiceEnvelope, voiceInstant } from "./voiceAmbient";
import { waveHeight, waveStep } from "../mobile/VoiceWave";

it("measures one block of samples without smoothing", () => {
  const block = (gain: number) => new Float32Array(1024).fill(gain);
  expect(voiceInstant(block(.001))).toBe(0);
  expect(voiceInstant(block(.2))).toBeGreaterThan(voiceInstant(block(.02)));
  expect(voiceInstant(block(1))).toBeLessThanOrEqual(1);
  expect(Number.isFinite(voiceInstant(new Float32Array([NaN, Infinity])))).toBe(true);
});

it("draws silence as dots and speech as bars that attack fast and release slowly", () => {
  expect(waveHeight(0, 30)).toBe(2.4);
  expect(waveHeight(1, 30)).toBe(30);
  expect(waveHeight(Number.NaN, 30)).toBe(2.4);
  let value = waveStep(0, 0, 0);
  expect(value).toBe(0);
  value = waveStep(value, .2, .9);
  expect(value).toBeGreaterThan(.55);
  const loud = value;
  value = waveStep(value, 0, 0);
  expect(value).toBeLessThan(loud);
  expect(value).toBeGreaterThan(loud * .5);
  expect(waveStep(Number.NaN, 2, 2)).toBeLessThanOrEqual(1);
});

it("leaves room for speech dynamics and needs twice the previous RMS to fill the bars", () => {
  const block = (gain: number) => new Float32Array(1024).fill(gain);
  const steadyBar = (rms: number) => {
    const samples = block(rms), peak = voiceInstant(samples);
    let level = 0, value = 0;
    for (let i = 0; i < 40; i++) {
      level = voiceEnvelope(samples, level, 50);
      value = waveStep(value, level, peak);
    }
    return waveHeight(value, 30);
  };
  const oldFullRms = 10 ** (-8 / 20);
  expect(steadyBar(.005)).toBe(2.4);
  expect(steadyBar(.02)).toBeLessThan(8);
  expect(steadyBar(.1)).toBeGreaterThan(12);
  expect(steadyBar(.1)).toBeLessThan(18);
  expect(steadyBar(oldFullRms)).toBeLessThan(26);
  expect(voiceInstant(block(oldFullRms * 1.9))).toBeLessThan(1);
  expect(steadyBar(oldFullRms * 2)).toBeCloseTo(30, 3);
});
