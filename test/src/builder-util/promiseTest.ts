import { mapConcurrently } from "builder-util"

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  let reject: (error: Error) => void = () => {}
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// lets the pool react to a settled task (start the next item) before the test looks at what has started
const flush = () => new Promise<void>(resolve => setImmediate(resolve))

describe("mapConcurrently", () => {
  test("returns the results in input order when the tasks finish in another order", async ({ expect }) => {
    const tasks = [deferred<string>(), deferred<string>(), deferred<string>()]
    const result = mapConcurrently(3, [0, 1, 2], index => tasks[index].promise)

    tasks[2].resolve("c")
    await flush()
    tasks[0].resolve("a")
    await flush()
    tasks[1].resolve("b")

    await expect(result).resolves.toEqual(["a", "b", "c"])
  })

  test("never runs more than `concurrency` tasks at once, and starts the next one as soon as one finishes", async ({ expect }) => {
    const tasks = [0, 1, 2, 3, 4].map(() => deferred<number>())
    const started: Array<number> = []
    const result = mapConcurrently(2, [0, 1, 2, 3, 4], index => {
      started.push(index)
      return tasks[index].promise
    })

    await flush()
    expect(started).toEqual([0, 1])

    tasks[1].resolve(1)
    await flush()
    expect(started).toEqual([0, 1, 2])

    tasks[0].resolve(0)
    await flush()
    expect(started).toEqual([0, 1, 2, 3])

    tasks[2].resolve(2)
    tasks[3].resolve(3)
    await flush()
    tasks[4].resolve(4)

    await expect(result).resolves.toEqual([0, 1, 2, 3, 4])
    expect(started).toEqual([0, 1, 2, 3, 4])
  })

  test("rejects with the first error and does not start the remaining items", async ({ expect }) => {
    const tasks = [0, 1, 2, 3].map(() => deferred<number>())
    const started: Array<number> = []
    const result = mapConcurrently(2, [0, 1, 2, 3], index => {
      started.push(index)
      return tasks[index].promise
    })

    await flush()
    tasks[1].reject(new Error("task 1 failed"))
    await expect(result).rejects.toThrow("task 1 failed")

    // a task still in flight when the pool rejected may settle later without starting anything new
    tasks[0].reject(new Error("task 0 failed"))
    await flush()
    expect(started).toEqual([0, 1])
  })

  test("resolves to an empty array for no items without calling the mapper", async ({ expect }) => {
    let calls = 0
    const result = await mapConcurrently(4, [], async () => {
      calls++
    })
    expect(result).toEqual([])
    expect(calls).toBe(0)
  })
})
