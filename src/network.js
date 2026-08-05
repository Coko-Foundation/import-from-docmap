const axios = require('axios')
const config = require('config')

const {
  labels: { PLUGIN_TAG },
} = require('./constants')

const { validateDataBasedOnSchema } = require('./helpers')

const sleep = delay =>
  new Promise(resolve => {
    setTimeout(resolve, delay)
  })

const CROSSREF_MAX_RETRIES = 5

const makeAuthenticatedCallToDataHub = async URL => {
  try {
    if (!URL) {
      throw new Error(`${PLUGIN_TAG} URL argument is undefined`)
    }

    const dataHubUsername =
      config.has('import-from-docmaps.dataHubUsername') &&
      config.get('import-from-docmaps.dataHubUsername')

    if (!dataHubUsername) {
      throw new Error(`${PLUGIN_TAG} DataHub credentials:username is undefined`)
    }

    const dataHubPassword =
      config.has('import-from-docmaps.dataHubPassword') &&
      config.get('import-from-docmaps.dataHubPassword')

    if (!dataHubPassword) {
      throw new Error(`${PLUGIN_TAG} DataHub credentials:password is undefined`)
    }

    const { data } = await axios.get(URL, {
      auth: {
        username: dataHubUsername,
        password: dataHubPassword,
      },
    })

    if (!data) {
      throw new Error(
        `${PLUGIN_TAG} request to ${URL} returned without any data`,
      )
    }

    return data
  } catch (e) {
    const { response } = e

    if (response) {
      const { status } = response

      if (status === 401) {
        throw new Error(
          `${PLUGIN_TAG} unauthorized resource requested from ${URL}.`,
        )
      }

      if (status === 404) {
        throw new Error(
          `${PLUGIN_TAG} resource requested from ${URL} not found.`,
        )
      }

      if (status >= 500) {
        throw new Error(
          `${PLUGIN_TAG} request to ${URL} failed as server is unreachable.`,
        )
      }
    }

    throw e
  }
}

const getInfoFromCrossrefInBulk = async (dois, logger, retryCount = 0) => {
  const crossrefURL =
    config.has('import-from-docmaps.crossrefURL') &&
    config.get('import-from-docmaps.crossrefURL')

  try {
    if (!crossrefURL) {
      throw new Error(`${PLUGIN_TAG} Crossref URL is undefined`)
    }

    if (!dois || dois.length < 1) {
      throw new Error(
        `${PLUGIN_TAG} DOIs provided as param is undefined or empty`,
      )
    }

    const { data } = await axios.get(`${crossrefURL}/?filter=${dois}&rows=100`)

    if (!data) {
      logger.error(
        `${PLUGIN_TAG} request to ${crossrefURL} returned without any data`,
      )

	  return []
    }

    const {
      message: { items },
    } = data

    return items
  } catch (e) {
    const { response } = e
    const status = response?.status

    // Transient failures: rate limits, server errors, and network errors
    // (no response). Retry these with backoff; the rest fail immediately.
    const isRetryable = !response || status === 429 || status >= 500

    if (isRetryable && retryCount < CROSSREF_MAX_RETRIES) {
      // Crossref may send Retry-After (seconds); otherwise back off exponentially.
      const retryAfterSeconds = Number(response?.headers?.['retry-after'])

      const backoff =
        Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
          ? retryAfterSeconds * 1000
          : 2 ** retryCount * 1000

      logger.info(
        `${PLUGIN_TAG} Crossref request failed (${
          status ?? e.message ?? 'network error'
        }); retrying in ${backoff}ms (attempt ${
          retryCount + 1
        }/${CROSSREF_MAX_RETRIES})`,
      )

      await sleep(backoff)

      return getInfoFromCrossrefInBulk(dois, logger, retryCount + 1)
    }

    if (!response) {
      logger.error(`${PLUGIN_TAG} ${e.message ?? e}`)
    } else if (status === 401) {
      logger.error(
        `${PLUGIN_TAG} unauthorized resource requested to ${crossrefURL} for DOIs ${dois}.`,
      )
    } else if (status === 404) {
      logger.error(
        `${PLUGIN_TAG} DOIs ${dois} requested from ${crossrefURL} not found.`,
      )
    } else if (status === 429) {
      logger.error(
        `${PLUGIN_TAG} call to Crossref's API returned too many requests; giving up after ${CROSSREF_MAX_RETRIES} retries`,
      )
    } else if (status >= 500) {
      logger.error(
        `${PLUGIN_TAG} request to ${crossrefURL} failed as server is unreachable after ${CROSSREF_MAX_RETRIES} retries`,
      )
    }

    return []
  }
}

const getDocMapsFromDataHub = async logger => {
  const dataHubIndexURL =
    config.has('import-from-docmaps.dataHubURL') &&
    config.get('import-from-docmaps.dataHubURL')

  if (!dataHubIndexURL) {
    throw new Error(`${PLUGIN_TAG} DataHub index URL is undefined`)
  }

  const response = await makeAuthenticatedCallToDataHub(dataHubIndexURL, logger)

  logger.info(`${PLUGIN_TAG} verifying validity of fetched data`)
  validateDataBasedOnSchema(response)
  logger.info(`${PLUGIN_TAG} verifying validity done`)

  const { docmaps } = response

  return docmaps
}

const scrapeDataFromURL = async (url, logger) => {
  try {
    return await makeAuthenticatedCallToDataHub(url, logger)
  } catch (e) {
    logger.error(`${PLUGIN_TAG} ${e.message}`)
    return ''
  }
}

module.exports = {
  getInfoFromCrossrefInBulk,
  getDocMapsFromDataHub,
  scrapeDataFromURL,
}
