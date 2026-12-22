import { describe, expect, it } from "vitest";
import { classifyMemoryQueryShape } from "./classify.js";
import { planMemoryRetrieval } from "./plan.js";

// a word that ends in "s" is a plural head noun only when it is a common noun. A name
// ("Charles", "Paris"), a possessive ("chris's") or a singular -s noun ("headquarters", "news")
// does not make the answer a set. Synthetic questions only.
const SET_VALUED = "aggregate:set-valued question (plural head noun)";
const setValued = (question: string): boolean => classifyMemoryQueryShape(question).matched.includes(SET_VALUED);

describe("set-valued questions (plural head noun)", () => {
  it("NAME_ENDING_IN_S: a capitalised name inside the question is not a plural head noun", () => {
    expect(setValued("Where does Charles live now?")).toBe(false);
    expect(setValued("What did Silas say about the launch?")).toBe(false);
    expect(setValued("Which office is closest to Paris?")).toBe(false);
    expect(setValued("What is the weather like in Texas?")).toBe(false);
  });

  it("NAME_ENDING_IN_S: the default law keeps the question, with no coverage pass", () => {
    const verdict = classifyMemoryQueryShape("Where does Charles live now?");
    expect(verdict.strategy).toBe("focused");
    expect(planMemoryRetrieval("Where does Charles live now?", {}, "auto").coverage).toBeUndefined();
  });

  it("POSSESSIVE: a word before 's is the owner, not a plural head noun", () => {
    expect(setValued("Where does chris's sister work?")).toBe(false);
    expect(setValued("What is thomas’s favourite drink?")).toBe(false);
  });

  it("SINGULAR_S_NOUNS: headquarters, news and the other singular -s nouns are not plurals", () => {
    expect(setValued("What is the headquarters address?")).toBe(false);
    for (const noun of ["headquarters", "news", "species", "means", "lens", "crisis", "physics", "politics", "ethics", "series", "status", "bus", "gas"]) {
      expect(setValued(`What was the ${noun} we talked about?`), noun).toBe(false);
    }
  });

  it("GUARD: a plural head noun keeps the set-valued route", () => {
    expect(setValued("Which cities have I lived in?")).toBe(true);
    expect(setValued("What hobbies does Charles have?")).toBe(true);
    expect(setValued("What books has Dana read?")).toBe(true);
    expect(setValued("Restaurants. Which restaurants did we try?")).toBe(true);
    expect(setValued("WHICH CITIES HAVE I LIVED IN?")).toBe(true);
    expect(planMemoryRetrieval("Which cities have I lived in?", {}, "auto").coverage).toBeDefined();
  });
});
