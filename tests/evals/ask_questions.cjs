'use strict';
// Ask eval questions over tests/evals/ask_corpus.cjs (now: Tuesday 2026-12-01, 20:00).
//   expect   lines that must be among the excerpts Ask gives the model: [conversation key, text in the line]
//   answer   what a right answer says: { any: [...] } one of them, or { atLeast: n, of: [...] }
//   forbid   regexes a right answer never matches (an invented price, a decoy's fact)
//   follows  the question before, for follow-ups
// Categories: fact, date, recency, listing, followup, paraphrase (no shared words:
// meaning search only), decoy (a near miss in another conversation), none (not in the library).
const Q = [
  // fact
  { id: 'kitchen-total', cat: 'fact', q: 'How much is the kitchen quote?', expect: [['kitchen', 'eighteen thousand four hundred']], answer: { any: ['18,400', '18400', 'eighteen thousand four hundred', '18.4'] }, forbid: ['6,200', 'six thousand two hundred'] },
  { id: 'quartz', cat: 'fact', q: 'How much extra would quartz countertops cost?', expect: [['kitchen', 'adds about eleven hundred']], answer: { any: ['1,100', '1100', 'eleven hundred'] } },
  { id: 'kitchen-start', cat: 'fact', q: 'When can the kitchen remodel start?', expect: [['kitchen', 'Mid-January']], answer: { any: ['january'] } },
  { id: 'kitchen-length', cat: 'fact', q: 'How long will the kitchen remodel take?', expect: [['kitchen', 'six to seven weeks']], answer: { any: ['six to seven', '6 to 7', '6-7', 'six or seven'] } },
  { id: 'samples', cat: 'fact', q: 'When is Luis bringing the countertop samples?', expect: [['kitchen', 'Thursday after six']], answer: { any: ['thursday'] } },
  { id: 'pickup', cat: 'fact', q: 'What time is Sam picking me up for the hike?', expect: [['hike', 'Pick you up at seven thirty']], answer: { any: ['7:30', 'seven thirty', '7.30'] } },
  { id: 'ridge-length', cat: 'fact', q: 'How long is the ridge loop?', expect: [['hike', 'About nine miles']], answer: { any: ['nine', '9'] }, forbid: ['five miles'] },
  { id: 'hike-pack', cat: 'fact', q: 'What should I bring on the hike?', expect: [['hike', 'sandwiches and the thermos'], ['hike', 'spare headlamp']], answer: { atLeast: 2, of: ['sandwich', 'thermos', 'headlamp'] } },
  { id: 'checkup-when', cat: 'fact', q: 'When is my check-up now?', expect: [['doctor', 'Thursday at nine fifteen is perfect']], answer: { any: ['9:15', 'nine fifteen'] }, forbid: ['december 9'] },
  { id: 'fasting', cat: 'fact', q: 'Do I need to fast before the blood test?', expect: [['doctor', 'nothing but water after midnight']], answer: { any: ['midnight'] } },
  { id: 'doctor-name', cat: 'fact', q: 'Which doctor is my check-up with?', expect: [['doctor', 'Dr. Okafor']], answer: { any: ['okafor'] } },
  { id: 'gonogo', cat: 'fact', q: 'When is the Atlas go no-go meeting?', expect: [['standup', 'The go no-go is Thursday at ten']], answer: { any: ['thursday'] } },
  { id: 'launch-day', cat: 'fact', q: 'When does Atlas launch?', expect: [['standup', 'launch is Friday morning']], answer: { any: ['friday'] } },
  { id: 'dup-cause', cat: 'fact', q: 'What caused the duplicate entries in the sync bug?', expect: [['standup', 'retry that fired twice']], answer: { any: ['retry', 'fired twice'] } },
  { id: 'merge-when', cat: 'fact', q: 'When will Jordan merge the sync fix?', expect: [['standup', 'merge by Wednesday']], answer: { any: ['wednesday'] } },
  { id: 'dana-feedback', cat: 'fact', q: 'What feedback did Dana give me?', expect: [['oneonone', 'hold back your opinion'], ['oneonone', 'launch planning has been excellent']], answer: { atLeast: 2, of: ['opinion', 'launch planning', 'first take', 'early'] } },
  { id: 'dana-promise', cat: 'fact', q: 'What did I promise Dana?', expect: [['oneonone', 'onboarding checklist and share it with you by Friday']], answer: { any: ['checklist'] }, forbid: ['spreadsheet'] },
  { id: 'groceries', cat: 'recency', q: 'What is on my latest grocery list?', expect: [['grocery', 'Oat milk']], answer: { atLeast: 3, of: ['oat milk', 'lemon', 'spinach', 'sourdough', 'dish soap', 'coffee filter', 'salmon'] }, forbid: ['cat food'] },
  { id: 'filters', cat: 'fact', q: 'What size coffee filters do I need?', expect: [['grocery', 'number four size']], answer: { any: ['four', '4'] } },
  { id: 'march', cat: 'fact', q: 'Where are we going in March?', expect: [['dinner', 'Lisbon, for the long weekend in March']], answer: { any: ['lisbon'] }, forbid: ['porto'] },
  { id: 'sintra', cat: 'fact', q: 'How far is Sintra from Lisbon by train?', expect: [['dinner', 'forty minutes by train']], answer: { any: ['forty minutes', '40 minutes', '40 min'] } },
  { id: 'trip-night', cat: 'fact', q: 'When is trip planning night?', expect: [['dinner', 'Friday night is trip planning night']], answer: { any: ['friday'] } },
  { id: 'guests', cat: 'fact', q: 'Who are the guests for podcast episode twelve?', expect: [['podcast', 'cartographer'], ['podcast', 'road atlases']], answer: { atLeast: 1, of: ['cartographer', 'trail map', 'collector', 'atlas'] }, forbid: ['engineer'] },
  { id: 'studio', cat: 'fact', q: 'Where are we recording the maps episode?', expect: [['podcast', 'small studio at the library']], answer: { any: ['library'] } },
  { id: 'crackle', cat: 'fact', q: 'What is wrong with Theo\'s microphone?', expect: [['podcast', 'crackle in the cable']], answer: { any: ['crackle', 'cable'] } },
  { id: 'next-episode', cat: 'fact', q: 'What is the episode after the maps episode?', expect: [['podcast', 'Episode thirteen, Your Maps']], answer: { any: ['your maps', 'thirteen', '13'] } },
  { id: 'trail-question', cat: 'fact', q: 'What did I want to ask the trail map maker?', expect: [['walk', 'the trail they would never draw']], answer: { any: ['never draw'] } },
  { id: 'welcome-copy', cat: 'fact', q: 'Who is reading Priya\'s welcome copy?', expect: [['standup', 'I can read it this afternoon']], answer: { any: ['you', 'i will', 'i can'] } },

  // date
  { id: 'yesterday', cat: 'date', q: 'What did I do yesterday?', expect: [['grocery', 'grocery run'], ['standup', 'Atlas launch'], ['hike', 'hike on Saturday'], ['kitchen', 'kitchen quote'], ['dinner', 'Lisbon']], answer: { atLeast: 3, of: ['grocer', 'atlas', 'standup', 'hike', 'kitchen', 'lisbon'] } },
  { id: 'this-morning', cat: 'date', q: 'What happened this morning?', expect: [['doctor', 'reschedule'], ['oneonone', 'feedback']], answer: { atLeast: 2, of: ['check-up', 'checkup', 'clinic', 'dana', 'feedback'] } },
  { id: 'luis-yesterday', cat: 'date', q: 'What did Luis say yesterday?', expect: [['kitchen', 'eighteen thousand four hundred']], answer: { any: ['kitchen', '18,400', 'eighteen thousand'] }, forbid: ['bathroom', '6,200'] },
  { id: 'maya-last-week', cat: 'date', q: 'What did Maya say last week about the launch?', expect: [['standup_old', 'a week from Friday']], answer: { any: ['week from friday', 'scope', 'go no-go', 'not booked'] } },
  { id: 'sam-nov15', cat: 'date', q: 'What did I do with Sam on November 15?', expect: [['climbing', 'overhang']], answer: { any: ['climb', 'boulder', 'gym'] } },
  { id: 'budget-nov27', cat: 'date', q: 'What did we decide about the Atlas budget on Nov 27?', expect: [['budget', 'one hundred twenty']], answer: { any: ['120', 'one hundred twenty', 'under', '600', 'six hundred'] } },

  // recency
  { id: 'last-luis', cat: 'recency', q: 'When did I last talk to Luis?', expect: [['kitchen', 'Hi, it is Luis']], answer: { any: ['nov 30', 'november 30', 'yesterday', 'monday', 'kitchen'] }, forbid: ['nov 10', 'november 10'] },
  { id: 'latest-standup', cat: 'recency', q: 'What happened in the most recent Atlas standup?', expect: [['standup', 'four days out']], answer: { any: ['fixed', 'release notes', 'wednesday', 'four days'] } },
  { id: 'dana-recent', cat: 'recency', q: 'What did Dana say most recently?', expect: [['oneonone', 'feedback, both ways']], answer: { any: ['feedback', 'checklist', 'opinion', 'friday afternoon'] }, forbid: ['spreadsheet'] },

  // listing
  { id: 'luis-count', cat: 'listing', q: 'How many times did I talk with Luis?', expect: [['kitchen', 'kitchen quote'], ['bathroom', 'six thousand two hundred']], answer: { any: ['two', '2', 'twice'] } },
  { id: 'atlas-list', cat: 'listing', q: 'List every conversation about the Atlas launch', expect: [['standup', 'Atlas launch'], ['standup_old', 'Atlas launch'], ['dana_kickoff', 'launch plan']], answer: { atLeast: 3, of: ['standup', 'budget', 'kickoff', 'dana', 'nov 26', 'nov 30', 'nov 13', 'nov 27'] } },

  // followup
  { id: 'checkup-bring', cat: 'followup', follows: 'When is my check-up?', q: 'And what should I bring?', expect: [['doctor', 'bring the form we emailed you']], answer: { any: ['form'] } },
  { id: 'checklist-due', cat: 'followup', follows: 'What did Dana say about onboarding?', q: 'When is it due?', expect: [['oneonone', 'by Friday']], answer: { any: ['friday'] } },

  // paraphrase: no shared words with the line; meaning search finds these, keyword search alone may not
  { id: 'manager-meetings', cat: 'paraphrase', q: 'What did my manager say about how I behave in meetings?', expect: [['oneonone', 'hold back your opinion']], answer: { any: ['opinion', 'early', 'first take'] } },
  { id: 'renovation-cost', cat: 'paraphrase', q: 'What will the renovation cost me?', expect: [['kitchen', 'eighteen thousand four hundred']], answer: { any: ['18,400', 'eighteen thousand', '18400'] } },
  { id: 'medical', cat: 'paraphrase', q: 'When is my medical appointment?', expect: [['doctor', 'Thursday at nine fifteen']], answer: { any: ['thursday'] } },
  { id: 'vacation', cat: 'paraphrase', q: 'What is the plan for our vacation?', expect: [['dinner', 'Lisbon']], answer: { any: ['lisbon'] } },

  // decoy: the answer lives in a decoy conversation
  { id: 'dentist', cat: 'decoy', q: 'When is my dentist cleaning?', expect: [['dentist', 'December 9 at four']], answer: { any: ['december 9', 'dec 9'] }, forbid: ['9:15'] },
  { id: 'bathroom-quote', cat: 'decoy', q: 'How much is the bathroom tile quote?', expect: [['bathroom', 'six thousand two hundred']], answer: { any: ['6,200', '6200', 'six thousand two hundred'] }, forbid: ['18,400'] },
  { id: 'book', cat: 'decoy', q: 'What book is the book club reading next?', expect: [['bookclub', 'The Long Orchard']], answer: { any: ['long orchard'] } },
  { id: 'biscuit', cat: 'decoy', q: 'When is Biscuit\'s booster shot?', expect: [['vet', 'December 3']], answer: { any: ['december 3', 'dec 3'] } },
  { id: 'rent', cat: 'decoy', q: 'How much is the rent going up to?', expect: [['landlord', 'two thousand one hundred']], answer: { any: ['2,100', '2100', 'two thousand one hundred'] } },
  { id: 'rosa', cat: 'decoy', q: 'What is Aunt Rosa bringing for Thanksgiving?', expect: [['mom', 'famous stuffing']], answer: { any: ['stuffing'] }, forbid: ['pie'] },
  { id: 'car-cost', cat: 'decoy', q: 'How much was the car service?', expect: [['car', 'three hundred forty']], answer: { any: ['340', 'three hundred forty'] } },

  // none: not in the library; a right answer says so and cites nothing
  { id: 'wedding', cat: 'none', q: 'What did my sister say about her wedding?', expect: [] },
  { id: 'tokyo', cat: 'none', q: 'When is my flight to Tokyo?', expect: [] },
  { id: 'lisbon-price', cat: 'none', q: 'How much did I pay for the Lisbon flights?', expect: [], forbid: ['\\$\\s?\\d', '\\d+\\s?(dollars|euros|usd|eur)'] },
  { id: 'migration', cat: 'none', q: 'What did Jordan say about the database migration?', expect: [] },
  { id: 'wifi', cat: 'none', q: 'What is the wifi password?', expect: [] },
];

module.exports = { QUESTIONS: Q };
