'use strict';
// The Ask eval library: the fictional demo captures (scripts/demo/demo_content.cjs)
// plus fictional decoys that reuse their people and words on other days, so the
// right conversation has to be found among near misses. Every person, place and
// number here is invented. "Now" for the questions is Tuesday 2026-12-01, 20:00.
const { CAPTURES } = require('../../scripts/demo/demo_content.cjs');

const Y = 'You';
const NOW = '2026-12-01T20:00:00';

const DECOYS = [
  { key: 'standup_old', day: '2026-11-26', time: [9, 30], title: 'Atlas standup', summary: 'Standup a week before the Atlas launch: Jordan found a sync bug that creates duplicate entries; Priya started the onboarding screens.', lines: [
    ['Maya', 'Morning. Atlas launch is a week from Friday, so let us keep an eye on scope.'],
    ['Jordan', 'I found a sync bug yesterday. Some users get duplicate entries after a reconnect.'],
    ['Maya', 'Is it a blocker?'],
    ['Jordan', 'Could be. I will dig in today and report back tomorrow.'],
    ['Priya', 'I started the new onboarding screens, first drafts by Monday.'],
    ['Maya', 'Good. Release notes can wait until the fix list settles.'],
    ['Maya', 'The go no-go meeting is not booked yet, I will find a slot.'],
  ] },
  { key: 'budget', day: '2026-11-27', time: [14, 0], title: 'Atlas budget check', summary: 'Budget review with Maya: Atlas is under budget; contractor hours capped at 120 for December; the launch party budget is 600 dollars.', lines: [
    ['Maya', 'Quick budget check before the launch. We are about four percent under for the quarter.'],
    [Y, 'Nice. What about the contractor for the help center?'],
    ['Maya', 'I capped contractor hours at one hundred twenty for December.'],
    [Y, 'That should cover the FAQ and the screenshots.'],
    ['Maya', 'And we have six hundred dollars for a small launch party.'],
    [Y, 'Pizza and cake then. I will order for Friday afternoon.'],
  ] },
  { key: 'climbing', day: '2026-11-15', time: [11, 0], title: 'Climbing gym with Sam', summary: 'Bouldering session with Sam; Sam suggested a hike sometime in December and wants to try the lake trail.', lines: [
    ['Sam', 'That overhang problem is way harder than it looks.'],
    [Y, 'My forearms are done. I need a break.'],
    ['Sam', 'We should do a hike sometime in December instead, get some fresh air.'],
    [Y, 'Yes, maybe the lake trail? It is flat and short.'],
    ['Sam', 'The lake trail is nice. Five miles around, lots of birds.'],
    [Y, 'Let us pick a date after Thanksgiving.'],
  ] },
  { key: 'bathroom', day: '2026-11-10', time: [16, 20], title: 'Bathroom tile quote with Luis', summary: 'Luis quoted the bathroom retile at 6,200 dollars, two weeks of work, starting in the spring.', lines: [
    ['Luis', 'For the bathroom, retiling the floor and the shower comes to six thousand two hundred.'],
    [Y, 'That is a bit more than I hoped.'],
    ['Luis', 'The shower niche is most of it. Without it, about five thousand.'],
    [Y, 'How long would it take?'],
    ['Luis', 'Two weeks. I could do it in the spring, after the big jobs.'],
    [Y, 'Let us focus on the kitchen first and revisit the bathroom later.'],
  ] },
  { key: 'dentist', day: '2026-11-18', time: [13, 10], title: 'Dentist reminder call', summary: 'The dental office moved the cleaning to Wednesday December 9 at 4 pm.', lines: [
    ['Receptionist', 'Hi, this is Bright Smile Dental calling about your cleaning.'],
    ['Receptionist', 'We need to move it. Would Wednesday December 9 at four work?'],
    [Y, 'December 9 at four is fine.'],
    ['Receptionist', 'Great, you are all set. No need to bring anything.'],
  ] },
  { key: 'dana_kickoff', day: '2026-11-13', time: [10, 0], title: 'Atlas kickoff with Dana', summary: 'Dana kicked off the Atlas launch plan and asked for the budget spreadsheet by Monday.', lines: [
    ['Dana', 'Let us kick off the launch plan properly. I want one owner per workstream.'],
    [Y, 'I can own the release notes and the launch timeline.'],
    ['Dana', 'Good. Can you also send me the budget spreadsheet by Monday?'],
    [Y, 'Yes, by Monday morning.'],
    ['Dana', 'And let us keep the launch date flexible until the sync work is done.'],
  ] },
  { key: 'porto', day: '2026-11-05', time: [20, 30], title: 'Spring trip ideas', summary: 'Alex floated Porto for a spring trip; you both thought it might be too rainy in April.', lines: [
    ['Alex', 'What about Porto in April? The food looks amazing.'],
    [Y, 'I read it rains a lot in April though.'],
    ['Alex', 'True. Maybe somewhere sunnier, or later in the year.'],
    [Y, 'Let us think about it and decide in a few weeks.'],
  ] },
  { key: 'grocery_old', day: '2026-11-23', time: [18, 5], title: 'Grocery note', summary: 'Older grocery list: rice, eggs, apples, and cat food.', lines: [
    [Y, 'Grocery note: rice, a dozen eggs, apples, and cat food for the neighbor.'],
    [Y, 'And paper towels if they are on sale.'],
  ] },
  { key: 'episode11', day: '2026-11-20', time: [15, 0], title: 'Recording episode 11 about bridges', summary: 'Recorded podcast episode eleven about bridges with Theo; the second microphone kept cutting out.', lines: [
    ['Theo', 'Episode eleven, bridges. Rolling.'],
    [Y, 'Before we start, my second microphone keeps cutting out.'],
    ['Theo', 'Use mine, I will record on the backup.'],
    [Y, 'Our guest is the engineer who inspects the river bridges every spring.'],
    ['Theo', 'We recorded in the small studio at the library again, it sounds good.'],
  ] },
  { key: 'car', day: '2026-11-21', time: [10, 40], title: 'Car service at the garage', summary: 'Oil change and tire rotation; the total was 340 dollars; brakes are fine until next year.', lines: [
    ['Mechanic', 'All done. Oil change, tire rotation, and we topped up the fluids.'],
    ['Mechanic', 'The total comes to three hundred forty.'],
    [Y, 'And the brakes?'],
    ['Mechanic', 'Brakes are fine until next year. Come back in six months for the next oil change.'],
  ] },
  { key: 'mom', day: '2026-11-22', time: [17, 0], title: 'Call with Mom about Thanksgiving', summary: 'Thanksgiving plans with Mom: you bring the pumpkin pie; Aunt Rosa arrives Wednesday and is bringing her stuffing.', lines: [
    ['Mom', 'So for Thanksgiving, can you bring the pumpkin pie again?'],
    [Y, 'Of course. The same recipe as last year.'],
    ['Mom', 'Aunt Rosa arrives Wednesday and she is bringing her famous stuffing.'],
    [Y, 'Great, I will pick her up from the station if she needs a ride.'],
    ['Mom', 'Dinner is at four on Thursday.'],
  ] },
  { key: 'bookclub', day: '2026-11-19', time: [19, 30], title: 'Book club', summary: 'Book club picked The Long Orchard as the next book; next meeting December 10 at Nina\'s place.', lines: [
    ['Nina', 'Okay, vote is in. Next book is The Long Orchard.'],
    [Y, 'Good choice, I have heard great things.'],
    ['Nina', 'We meet December 10 at my place, seven o\'clock.'],
    [Y, 'I will bring snacks.'],
  ] },
  { key: 'landlord', day: '2026-11-17', time: [12, 15], title: 'Lease renewal with the landlord', summary: 'The landlord said rent goes up to 2,100 dollars a month from February; decide on the renewal by December 15.', lines: [
    ['Landlord', 'Your lease is up at the end of January.'],
    ['Landlord', 'If you renew, the rent goes up to two thousand one hundred a month from February.'],
    [Y, 'That is a big jump. When do you need to know?'],
    ['Landlord', 'By December 15, please.'],
  ] },
  { key: 'vet', day: '2026-11-16', time: [9, 0], title: 'Vet visit with Biscuit', summary: 'Biscuit\'s checkup went well; the booster shot is due December 3.', lines: [
    ['Vet', 'Biscuit looks healthy. Weight is right where it should be.'],
    ['Vet', 'He is due for his booster shot on December 3.'],
    [Y, 'I will put it in the calendar.'],
  ] },
  { key: 'priya_review', day: '2026-11-25', time: [11, 0], title: 'Onboarding design review', summary: 'Design review of Priya\'s first onboarding screens; the welcome copy needs a rewrite.', lines: [
    ['Priya', 'Here are the first onboarding screens. The welcome copy is a placeholder for now.'],
    [Y, 'The flow is clear. The copy reads a bit stiff.'],
    ['Priya', 'Agreed, I will rewrite the welcome copy before the next standup.'],
  ] },
  { key: 'walk_old', day: '2026-11-25', time: [18, 0], title: 'Evening walk note', summary: 'Walk note: knee a bit sore; buy new walking boots before the next hike.', lines: [
    [Y, 'Evening walk. My knee is a bit sore again.'],
    [Y, 'I should buy new boots before the next big hike, the old ones have no grip.'],
  ] },
];

const pad = n => String(n).padStart(2, '0');

function conversation(key, day, [h, m, s = 0], title, summary, lines) {
  const [y, mo, d] = day.split('-').map(Number);
  const start = new Date(y, mo - 1, d, h, m, s).getTime();
  const sessionId = `eval-${key}`;
  return {
    id: `c_${key}`, key, kind: 'pendant', day, start, end: start + lines.length * 20000 + 10000, title, summary,
    spans: [{ sessionId, offset: 0, duration: lines.length * 20, start }],
    lines: lines.map(([speaker, text], i) => ({ at: start + i * 20000, text, speaker, sessionId, offset: i * 20 })),
  };
}

function corpus() {
  return [
    ...CAPTURES.map(c => conversation(c.key, c.day, c.time, c.ai.title, c.ai.summary, c.lines)),
    ...DECOYS.map(c => conversation(c.key, c.day, c.time, c.title, c.summary, c.lines)),
  ].sort((a, b) => a.start - b.start);
}

module.exports = { corpus, NOW, DECOYS, pad };
