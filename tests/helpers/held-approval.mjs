/** A host decision, or 'hold' while the request still waits for the person. */
export function answerOrHold(pending, ms = 60) {
  let timer;
  return Promise.race([
    Promise.resolve(pending).then((response) => response.decision),
    new Promise((resolve) => { timer = setTimeout(() => resolve('hold'), ms); }),
  ]).finally(() => clearTimeout(timer));
}
