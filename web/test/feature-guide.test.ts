import test from 'node:test'
import assert from 'node:assert/strict'
import {
  GUIDE_FLOWS,
  GUIDE_STEPS,
  advanceGuideStep,
  closeFeatureGuide,
  computePopoverPosition,
  computeSpotlightBox,
  getGuideState,
  markGuideSampleApproved,
  markGuideSampleDispatched,
  nextGuideTransition,
  openFeatureGuide,
  resetGuideStateForTest,
  selectGuideFlow,
  shouldAutoOpenGuide,
  shouldShowStarterChecklist,
} from '../src/features/guide/guideModel.ts'

test('shouldAutoOpenGuide only opens on explicit query triggers while shouldShowStarterChecklist handles first-run Today guidance', () => {
  assert.equal(shouldAutoOpenGuide({ onboardingDone: false, guideDone: false }), false)
  assert.equal(shouldAutoOpenGuide({ onboardingDone: true, guideDone: false }), false)
  assert.equal(shouldAutoOpenGuide({ onboardingDone: true, guideDone: true }), false)
  assert.equal(shouldAutoOpenGuide({ onboardingDone: true, guideDone: true }, '?aa-guide=1'), true)
  assert.equal(shouldAutoOpenGuide({ onboardingDone: true, guideDone: true }, '', '#/today?guide=1'), true)
  assert.equal(shouldAutoOpenGuide({ onboardingDone: false, guideDone: false }, '?aa-guide=1'), false)

  assert.equal(shouldShowStarterChecklist({ onboardingDone: false, guideDone: false }), false)
  assert.equal(shouldShowStarterChecklist({ onboardingDone: true, guideDone: false }), true)
  assert.equal(shouldShowStarterChecklist({ onboardingDone: true, guideDone: true }), false)
  assert.equal(shouldShowStarterChecklist({ onboardingDone: true }), false)
})

test('Plan 2 covers all 3 real flows with 2 steps each and deterministic flow transitions', () => {
  assert.deepEqual(GUIDE_FLOWS, ['daily', 'external', 'project'])
  for (const flow of GUIDE_FLOWS) {
    assert.equal(GUIDE_STEPS[flow].length, 2)
  }
  assert.equal(GUIDE_STEPS.daily[0].page, 'chat')
  assert.equal(GUIDE_STEPS.external[0].page, 'today')
  assert.equal(GUIDE_STEPS.external[1].page, 'today')
  assert.equal(GUIDE_STEPS.project[0].page, 'chat')
  assert.equal(GUIDE_STEPS.project[1].page, 'docs')

  assert.deepEqual(nextGuideTransition('daily', 0), { kind: 'step', flow: 'daily', step: 1 })
  assert.deepEqual(nextGuideTransition('daily', 1), { kind: 'flow', flow: 'external', step: 0 })
  assert.deepEqual(nextGuideTransition('external', 0), { kind: 'step', flow: 'external', step: 1 })
  assert.deepEqual(nextGuideTransition('external', 1), { kind: 'flow', flow: 'project', step: 0 })
  assert.deepEqual(nextGuideTransition('project', 0), { kind: 'step', flow: 'project', step: 1 })
  assert.deepEqual(nextGuideTransition('project', 1), { kind: 'finish' })
})

test('guide store transitions cleanly across picker, scenario selection, sample micro-actions, and finish', () => {
  resetGuideStateForTest()
  assert.equal(getGuideState().phase, 'closed')

  openFeatureGuide()
  assert.equal(getGuideState().phase, 'picker')

  selectGuideFlow('external', 0)
  assert.equal(getGuideState().phase, 'tour')
  assert.equal(getGuideState().flow, 'external')
  assert.equal(getGuideState().step, 0)

  markGuideSampleDispatched()
  assert.equal(getGuideState().sampleDispatched, true)
  assert.equal(getGuideState().step, 1)

  markGuideSampleApproved()
  assert.equal(getGuideState().sampleApproved, true)
  assert.ok(getGuideState().seenFlows.includes('external'))

  assert.equal(advanceGuideStep(), 'continued')
  assert.equal(getGuideState().flow, 'project')
  assert.equal(getGuideState().step, 0)

  assert.equal(advanceGuideStep(), 'continued')
  assert.equal(getGuideState().step, 1)

  assert.equal(advanceGuideStep(), 'finished')
  assert.equal(getGuideState().phase, 'closed')
  assert.ok(getGuideState().seenFlows.includes('project'))

  openFeatureGuide('daily')
  assert.equal(getGuideState().phase, 'tour')
  assert.equal(getGuideState().flow, 'daily')
  closeFeatureGuide()
  assert.equal(getGuideState().phase, 'closed')
})

test('computeSpotlightBox and computePopoverPosition stay clamped inside desktop and mobile viewports', () => {
  const spot = computeSpotlightBox({ left: 2, top: 2, width: 120, height: 60 }, { width: 390, height: 844 }, 6)
  assert.ok(spot.left >= 4 && spot.top >= 4)
  assert.ok(spot.left + spot.width <= 386)
  assert.ok(spot.radius <= 14)

  const popDesk = computePopoverPosition(
    { left: 60, top: 120, width: 520, height: 180 },
    { width: 304, height: 190 },
    { width: 1280, height: 800 },
    'right',
  )
  assert.ok(popDesk.left >= 580)
  assert.ok(popDesk.left + 304 <= 1268)

  const popPhone = computePopoverPosition(
    { left: 12, top: 480, width: 366, height: 220 },
    { width: 304, height: 200 },
    { width: 390, height: 844 },
    'top',
    { top: 102, bottom: 76 },
  )
  assert.ok(popPhone.left >= 12 && popPhone.left + 304 <= 378)
  assert.ok(popPhone.top >= 102 && popPhone.top + 200 <= 768)
})
