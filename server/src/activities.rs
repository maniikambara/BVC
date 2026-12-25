//! Things people in a call do together: a poll, a countdown, a wheel and tic-tac-toe.
//! The server decides every result, so everyone sees the same one. All of it ends with the call.

use std::collections::BTreeMap;

use argon2::password_hash::rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const MAX_OPTIONS: usize = 10;
const MAX_TEXT: usize = 80;
const MAX_SECONDS: u64 = 3600;

#[derive(Default, Serialize)]
pub struct Activities {
    pub poll: Option<Poll>,
    pub timer: Option<Timer>,
    pub game: Option<Game>,
}

#[derive(Clone, Serialize)]
pub struct Person {
    pub id: u64,
    pub name: String,
}

#[derive(Serialize)]
pub struct Poll {
    question: String,
    options: Vec<String>,
    /// Account id to the option they picked.
    votes: BTreeMap<u64, usize>,
    by: Person,
    open: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Timer {
    ends_at: u64,
    by: Person,
}

/// Tic-tac-toe. Whoever starts it plays X, and the first one to accept plays O.
#[derive(Serialize)]
pub struct Game {
    x: Person,
    o: Option<Person>,
    board: [Option<char>; 9],
    turn: char,
    /// 'X', 'O', or '=' for a draw.
    result: Option<char>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case")]
pub enum Action {
    PollStart {
        question: String,
        options: Vec<String>,
    },
    PollVote {
        option: usize,
    },
    PollEnd,
    PollClear,
    TimerStart {
        seconds: u64,
    },
    TimerStop,
    Wheel {
        options: Vec<String>,
    },
    GameStart,
    GameJoin,
    GameMove {
        cell: usize,
    },
    GameEnd,
}

/// What to tell the room after an action.
pub enum Outcome {
    /// The activities changed: send all of them.
    Changed,
    /// Only this message.
    Say(Value),
    /// Not possible. Tell the person why.
    No(&'static str),
}

fn clean(text: &str) -> Option<String> {
    let text: String = text
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_TEXT)
        .collect();
    (!text.is_empty()).then_some(text)
}

fn clean_options(options: &[String]) -> Option<Vec<String>> {
    let options: Vec<String> = options
        .iter()
        .take(MAX_OPTIONS)
        .filter_map(|o| clean(o))
        .collect();
    (options.len() >= 2).then_some(options)
}

impl Activities {
    pub fn act(&mut self, me: Person, is_admin: bool, action: Action, now: u64) -> Outcome {
        use Outcome::*;
        match action {
            Action::PollStart { question, options } => {
                if self.poll.as_ref().is_some_and(|p| p.open) {
                    return No("End the current poll first");
                }
                let (Some(question), Some(options)) = (clean(&question), clean_options(&options))
                else {
                    return No("A poll needs a question and at least two options");
                };
                self.poll = Some(Poll {
                    question,
                    options,
                    votes: BTreeMap::new(),
                    by: me,
                    open: true,
                });
            }
            Action::PollVote { option } => match &mut self.poll {
                Some(p) if p.open && option < p.options.len() => {
                    p.votes.insert(me.id, option);
                }
                _ => return No("That poll has ended"),
            },
            Action::PollEnd => match &mut self.poll {
                Some(p) if p.by.id == me.id || is_admin => p.open = false,
                _ => return No("Only the person who started the poll can end it"),
            },
            Action::PollClear => match &self.poll {
                Some(p) if p.open => return No("End the poll first"),
                _ => self.poll = None,
            },
            Action::TimerStart { seconds } => {
                if !(1..=MAX_SECONDS).contains(&seconds) {
                    return No("A countdown runs for 1 second to 1 hour");
                }
                self.timer = Some(Timer {
                    ends_at: now + seconds * 1000,
                    by: me,
                });
            }
            Action::TimerStop => self.timer = None,
            Action::Wheel { options } => {
                let Some(options) = clean_options(&options) else {
                    return No("The wheel needs at least two options");
                };
                let index = OsRng.next_u32() as usize % options.len();
                return Say(
                    json!({ "type": "wheel", "options": options, "index": index, "by": me }),
                );
            }
            Action::GameStart => {
                if self.game.as_ref().is_some_and(|g| g.result.is_none()) {
                    return No("A game is already running");
                }
                self.game = Some(Game {
                    x: me,
                    o: None,
                    board: [None; 9],
                    turn: 'X',
                    result: None,
                });
            }
            Action::GameJoin => match &mut self.game {
                Some(g) if g.o.is_none() && g.x.id != me.id => g.o = Some(me),
                _ => return No("That game already has two players"),
            },
            Action::GameMove { cell } => match &mut self.game {
                Some(g) => {
                    if !g.play(me.id, cell) {
                        return No("It is not your turn");
                    }
                }
                None => return No("That game has ended"),
            },
            Action::GameEnd => match &self.game {
                Some(g) if g.has(me.id) || g.result.is_some() || is_admin => self.game = None,
                _ => return No("Only the players can end the game"),
            },
        }
        Changed
    }
}

impl Game {
    fn has(&self, id: u64) -> bool {
        self.x.id == id || self.o.as_ref().is_some_and(|o| o.id == id)
    }

    fn play(&mut self, id: u64, cell: usize) -> bool {
        let Some(o) = &self.o else { return false };
        let player = if self.turn == 'X' { self.x.id } else { o.id };
        if self.result.is_some() || player != id || self.board.get(cell) != Some(&None) {
            return false;
        }
        self.board[cell] = Some(self.turn);
        const LINES: [[usize; 3]; 8] = [
            [0, 1, 2],
            [3, 4, 5],
            [6, 7, 8],
            [0, 3, 6],
            [1, 4, 7],
            [2, 5, 8],
            [0, 4, 8],
            [2, 4, 6],
        ];
        if LINES
            .iter()
            .any(|l| l.iter().all(|&i| self.board[i] == Some(self.turn)))
        {
            self.result = Some(self.turn);
        } else if self.board.iter().all(Option::is_some) {
            self.result = Some('=');
        }
        self.turn = if self.turn == 'X' { 'O' } else { 'X' };
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn person(id: u64) -> Person {
        Person {
            id,
            name: format!("p{id}"),
        }
    }
    fn ok(a: &mut Activities, who: u64, action: Action) -> bool {
        !matches!(a.act(person(who), false, action, 0), Outcome::No(_))
    }

    #[test]
    fn a_poll_counts_one_vote_per_person() {
        let mut a = Activities::default();
        let start = |options: &[&str]| Action::PollStart {
            question: "Which map?".into(),
            options: options.iter().map(|s| s.to_string()).collect(),
        };
        assert!(!ok(&mut a, 1, start(&["only one", "  "])));
        assert!(ok(&mut a, 1, start(&["A", "B"])));
        assert!(!ok(&mut a, 2, start(&["C", "D"])));
        assert!(ok(&mut a, 2, Action::PollVote { option: 0 }));
        assert!(ok(&mut a, 2, Action::PollVote { option: 1 }));
        assert!(!ok(&mut a, 2, Action::PollVote { option: 2 }));
        assert_eq!(a.poll.as_ref().unwrap().votes, BTreeMap::from([(2, 1)]));
        assert!(!ok(&mut a, 2, Action::PollEnd));
        assert!(ok(&mut a, 1, Action::PollEnd));
        assert!(!ok(&mut a, 2, Action::PollVote { option: 0 }));
    }

    #[test]
    fn tic_tac_toe_follows_the_rules() {
        let mut a = Activities::default();
        assert!(ok(&mut a, 1, Action::GameStart));
        assert!(!ok(&mut a, 1, Action::GameMove { cell: 0 })); // nobody to play against yet
        assert!(!ok(&mut a, 1, Action::GameJoin));
        assert!(ok(&mut a, 2, Action::GameJoin));
        assert!(!ok(&mut a, 3, Action::GameJoin));
        for (who, cell) in [(1, 0), (2, 3), (1, 1), (2, 4)] {
            assert!(ok(&mut a, who, Action::GameMove { cell }));
        }
        assert!(!ok(&mut a, 2, Action::GameMove { cell: 5 })); // not their turn
        assert!(!ok(&mut a, 1, Action::GameMove { cell: 3 })); // taken
        assert!(!ok(&mut a, 1, Action::GameMove { cell: 9 }));
        assert!(ok(&mut a, 1, Action::GameMove { cell: 2 }));
        assert_eq!(a.game.as_ref().unwrap().result, Some('X'));
        assert!(!ok(&mut a, 2, Action::GameMove { cell: 5 }));
    }

    #[test]
    fn the_wheel_and_the_countdown_check_their_input() {
        let mut a = Activities::default();
        assert!(!ok(
            &mut a,
            1,
            Action::Wheel {
                options: vec!["one".into()]
            }
        ));
        let Outcome::Say(said) = a.act(
            person(1),
            false,
            Action::Wheel {
                options: vec!["a".into(), "b".into()],
            },
            0,
        ) else {
            panic!("no result")
        };
        assert!(said["index"].as_u64().unwrap() < 2);
        assert!(!ok(&mut a, 1, Action::TimerStart { seconds: 0 }));
        assert!(!ok(&mut a, 1, Action::TimerStart { seconds: 3601 }));
        assert!(ok(&mut a, 1, Action::TimerStart { seconds: 5 }));
        assert_eq!(a.timer.as_ref().unwrap().ends_at, 5000);
    }
}
