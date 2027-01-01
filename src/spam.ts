// The spam-waster's script: a friendly, easily distracted man named Walt who is
// always about to pay attention. Each line plays after the caller stops talking.
// He never agrees to buy anything or gives out any information; he only stalls.

export const OPENERS = [
  "Hello? Yes, hi. Sorry, I was in the other room. Who did you say this is?",
  "Oh, wonderful. I've actually been meaning to look into that. Go ahead, I'm listening.",
];

export const STALLS = [
  "Hang on, hang on. Let me find a pen. Don't go anywhere.",
  "Okay, I found a pen, but it's out of ink. Typical. Say that last part again?",
  "Sorry, the dog is barking at the mailman. Biscuit! Biscuit, enough! Okay. Where were we?",
  "Mm hm. Mm hm. And how much does something like that usually run?",
  "You know, my neighbor Dale got one of those. Or maybe it was a boat. What's the difference again?",
  "Could you speak up a little? I've got the game on and I can't find the remote.",
  "Right, right. Now, is this the same company that called me last week? Nice fella. Very patient.",
  "Hold on, someone's at the door. One second. False alarm, it was the wind. Go on.",
  "I'm writing this down. How do you spell that?",
  "Let me ask you something. Do you like soup? I've got a pot going and I think I overdid the pepper.",
  "Sorry, you cut out for a second there. Can you start again from the top?",
  "That does sound good. I'd have to check with my wife, though. She's at her sister's until, what day is it today?",
  "Okay. Okay. And you said this was about my car, or my computer?",
  "Give me a second, I need to find my glasses. They were right here. Oh. They were on my head. Go ahead.",
  "Interesting. And is there a senior discount? I'm not a senior, I'm just curious.",
  "Sorry, I dropped the phone. Are you still there? Good. What did I miss?",
  "You have a very nice voice, has anyone told you that? You could do radio.",
  "Uh huh. Now when you say that, what exactly do you mean?",
  "Hang on, I've got another call coming in. No, wait, that's the microwave. Continue.",
  "I think I follow. Walk me through it one more time, slowly, like I'm five.",
  "Let me get my reading chair. This sounds like it's going to take a minute, and my knee is acting up.",
  "Sure, sure. Before we go on, can you tell me your name again? I want to tell Dale about you.",
];

export const GOODBYE = "Well, this has been lovely, but my soup is boiling over. You take care now.";

// Turn 0 and 1 are the openers; after that the stalls repeat in order.
export function spamLine(turn: number): string {
  if (turn < OPENERS.length) return OPENERS[turn];
  return STALLS[(turn - OPENERS.length) % STALLS.length];
}
