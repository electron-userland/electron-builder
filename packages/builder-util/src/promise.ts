import chalk from "chalk"
import asyncPool from "tiny-async-pool"

export function printErrorAndExit(error: Error) {
  console.error(chalk.red((error.stack || error).toString()))
  process.exit(1)
}

// you don't need to handle error in your task - it is passed only indicate status of promise
export async function executeFinally<T>(promise: Promise<T>, task: (isErrorOccurred: boolean) => Promise<any>): Promise<T> {
  let result: T | null = null
  try {
    result = await promise
  } catch (originalError: any) {
    try {
      await task(true)
    } catch (taskError: any) {
      throw new NestedError([originalError, taskError])
    }

    throw originalError
  }

  await task(false)
  return result
}

export class NestedError extends Error {
  constructor(errors: Array<Error>, message = "Compound error: ") {
    let m = message
    let i = 1
    for (const error of errors) {
      const prefix = `Error #${i++} `
      m += `\n\n${prefix}${"-".repeat(80)}\n${error.stack}`
    }
    super(m)
  }
}

export function orNullIfFileNotExist<T>(promise: Promise<T>): Promise<T | null> {
  return orIfFileNotExist(promise, null)
}

export function orIfFileNotExist<T>(promise: Promise<T>, fallbackValue: T): Promise<T> {
  return promise.catch((e: any) => {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") {
      return fallbackValue
    }
    throw e
  })
}

/**
 * Like `Promise.all(items.map(mapper))`, but with at most `concurrency` calls of `mapper` in flight. Results keep the input
 * order, and the first rejection rejects without starting the remaining items.
 */
export async function mapConcurrently<IN, OUT>(concurrency: number, items: ReadonlyArray<IN>, mapper: (item: IN) => Promise<OUT>): Promise<Array<OUT>> {
  const results = new Array<OUT>(items.length)
  // tiny-async-pool only runs the tasks while it is iterated, and yields results in completion order
  const indexed = items.map((item, index) => ({ item, index }))
  for await (const { index, value } of asyncPool(concurrency, indexed, async ({ item, index }) => ({ index, value: await mapper(item) }))) {
    results[index] = value
  }
  return results
}
