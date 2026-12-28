/** SYNTHETIC fixture documents for the RAG tests. They are written for testing only — not real sources. */
const rep = (t: string, n = 1) => Array.from({ length: n }, () => t).join(" ");

export const HABITS = `SYNTHETIC FIXTURE — A Short Guide to Habit Formation

CHAPTER I. Cues and Repetition

A habit is a behaviour that has been repeated in a stable context until it runs automatically, with little conscious thought. The process starts with a cue, such as finishing breakfast, which triggers a routine, such as brushing your teeth, which delivers a small reward. Each time the loop is repeated the association between the context and the action grows stronger, and the behaviour requires less willpower. People who want a new routine are advised to anchor it to an existing cue and to make the first step so small that it cannot be refused. ${rep("Repetition in the same place at the same time is what turns an intention into an automatic response.", 4)}

Motivation is unreliable, so the environment should do the work. Removing friction from the desired action and adding friction to the unwanted one shifts what is easy, and what is easy gets repeated. A person trying to build a reading routine leaves the book on the pillow; a person trying to cut snacking stores them out of sight. ${rep("Small environmental changes compound into large behavioural differences over months.", 4)}

CHAPTER II. How Long Habits Take

There is no magic number of days. In one study of new routines the time to reach automaticity ranged from about three weeks to more than eight months, with a median near two months, and missing a single day did not derail the process. What mattered was returning to the behaviour quickly after a lapse. ${rep("Consistency over weeks, not perfection on any given day, predicts whether a routine will stick.", 4)} Tracking streaks can help, but only when a missed day is treated as data rather than as failure.`;

export const CONTROL = `SYNTHETIC FIXTURE — On What Is In Our Power

CHAPTER I. The Two Kinds of Things

Some things depend on us and some do not. Our opinions, our choices, our desires and our efforts are up to us. Our reputation, our wealth, our health, and the weather are not entirely up to us, because other people and chance have a hand in them. The wise person spends energy only on the first kind of thing, and meets the second kind with calm acceptance. ${rep("Serenity begins when we stop demanding that the world obey our wishes and instead govern our own judgements.", 4)}

When something troubles you, ask first whether it lies within your power to change. If it does, act. If it does not, the trouble is not in the event itself but in the value you have placed upon it. ${rep("We are disturbed not by events but by the views we take of them.", 4)}

CHAPTER II. Practice

Each morning rehearse the obstacles of the day: the rude colleague, the delayed train, the unexpected bill. Decide in advance how a steady person would respond. ${rep("Preparation turns surprise into practice and keeps the mind free of resentment.", 4)}`;

export const MONEY = `SYNTHETIC FIXTURE — A Primer on Personal Finance

CHAPTER I. Safety First

Before investing, build an emergency fund covering three to six months of essential expenses. This buffer keeps an unexpected job loss or medical bill from forcing you to sell assets at a bad moment. Keep it in a boring, liquid account. ${rep("A cash buffer is what lets every other financial decision be made calmly rather than under pressure.", 4)}

CHAPTER II. Compounding

Low-cost index funds let an ordinary saver own a broad slice of the market without picking winners. Returns compound: growth earns growth, and time in the market matters more than clever timing. Fees matter too, because a one percent annual fee can consume a quarter of lifetime returns. ${rep("Diversification, low costs and patience are the dull ingredients of long-term wealth.", 4)} Major purchases and business risks should be tested against your savings buffer before you commit.`;

export const RARE = `SYNTHETIC FIXTURE — Network Engineering Memo

The zxqv-7741 handshake protocol specifies how two routers exchange capability frames before opening a session. Each frame carries a version byte, a capability bitmap and a checksum. ${rep("Routers that disagree on the bitmap must fall back to the lowest common capability set and log the mismatch.", 5)} The memo also covers retransmission timers, buffer sizing for line cards and the rack layout used in the laboratory. ${rep("Line cards are labelled from left to right and the spare cards are stored on the third shelf.", 4)}`;

export const PRIVATE_NOTES = `My notes on the bakery plan

I am planning a small bakery next to my teaching job. I have about six months of expenses saved and my partner is supportive. My goal is to find steady income before the savings run out. ${rep("I keep going back and forth between stability and the chance to build something new.", 4)}

Questions I still need to answer: what is the minimum monthly income that would let me continue, and what would I do if my savings shrink to three months of expenses? ${rep("I should talk to two people who have opened a similar shop and ask what they wish they had known.", 3)}`;
