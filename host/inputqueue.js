'use strict';
/**
 * 输入的串行队列（main.js 里注入键鼠、粘贴图片、粘贴文件路径、松开按住的键都排在这里）。
 *
 * 以前是一条 promise 链：每来一个事件就接到链尾，移动指针也一样。前面的事件一等（切前台等 60 毫秒、粘贴图片等 400 毫秒），
 * 后面积压的几十条移动就得一条条执行完，指针拖着尾巴追（docs/05 的 2.71）。现在改成一个显式的队列：
 *
 * - 按到达顺序一个个执行，前一个结束（成功或抛错）才开始下一个，先后顺序和以前一样。
 * - 带了合并键（coalesce）的任务进队时，如果队尾那个还没开始执行的任务合并键相同，就用新的替掉它：
 *   同一个控制端、同一个目标连着来的移动只留最后一条。已经开始执行的不动；中间隔着别的事件（按下、松开、滚轮、
 *   别的控制端的移动……）的也不合并，顺序不会乱。
 * - 被替掉的任务不执行，它的 promise 以 undefined 结束。
 * - 某个任务抛错只交给 onError，不影响后面的。
 */

/**
 * @param {{ onError?: (err: any, label?: string) => void }} [opts]
 */
function createInputQueue({ onError = () => {} } = {}) {
  /** 还没开始执行的任务：{ run, coalesce, label, resolve, reject } */
  const pending = [];
  let running = false;
  let merged = 0;

  function pump() {
    if (running) return;
    const job = pending.shift();
    if (!job) return;
    running = true;
    let p;
    try {
      p = Promise.resolve(job.run());
    } catch (err) {
      p = Promise.reject(err);
    }
    p.then(
      (v) => job.resolve(v),
      (err) => {
        try {
          onError(err, job.label);
        } catch {
          /* ignore */
        }
        job.reject(err);
      }
    ).finally(() => {
      running = false;
      pump();
    });
  }

  /**
   * 排一个任务。
   * @param {() => any} run 执行的函数，可以返回 promise
   * @param {{ coalesce?: string, label?: string }} [opts] coalesce：合并键，队尾连着的同键任务只留最后一个
   * @returns {Promise<any>} 任务的结果；抛错时 reject（错误也已经交给 onError）；被合并掉时以 undefined 结束
   */
  function push(run, { coalesce, label } = {}) {
    return new Promise((resolve, reject) => {
      const job = { run, coalesce, label, resolve, reject };
      const last = pending[pending.length - 1];
      if (coalesce && last && last.coalesce === coalesce) {
        pending[pending.length - 1] = job;
        merged++;
        last.resolve(undefined);
      } else {
        pending.push(job);
      }
      // 不在这里同步执行：调用方这一轮里接着排的事件也要先进队，和以前的 promise 链一样是下一拍才开始
      queueMicrotask(pump);
    });
  }

  return {
    push,
    /** 排着还没执行的任务数 */
    size: () => pending.length,
    /** 正在执行一个任务 */
    busy: () => running,
    /** 一共合并掉了多少个任务 */
    merged: () => merged,
  };
}

module.exports = { createInputQueue };
