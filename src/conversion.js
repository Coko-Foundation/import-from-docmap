const chunk = require('lodash/chunk')
const { scrapeDataFromURL, getInfoFromCrossrefInBulk } = require('./network')

const {
  statuses: { OUTPUT_TYPE_EVALUATION_SUMMARY, OUTPUT_TYPE_REVIEW_ARTICLE },
  labels: { PLUGIN_TAG },
} = require('./constants')

const {
  docmapsCleaner,
  generateURLBasedOnDOI,
  getDocmapIdentifier,
  getDocmapStepIds,
  getDOIfromStepInputs,
  getStepByKey,
  getSubmissionFormTitleType,
  shouldCreateManuscript,
  shouldExtractReviewsAndDecision,
  getDOIsFromDocmap,
} = require('./helpers')

const sleep = delay =>
  new Promise(resolve => {
    setTimeout(resolve, delay)
  })

const createManuscript = (
  identifier,
  DOI,
  manuscriptBlueprint,
  submissionFormTitleType,
  crossrefDictionary,
  logger,
) => {
  const newManuscript = JSON.parse(JSON.stringify(manuscriptBlueprint))

  newManuscript.shortId = parseInt(identifier, 10)
  newManuscript.doi = generateURLBasedOnDOI(DOI)
  newManuscript.submission.articleId = identifier
  newManuscript.isImported = true
  newManuscript.submission.$doi = generateURLBasedOnDOI(DOI)

  const crossrefEntry = crossrefDictionary[DOI?.toLowerCase()]

  newManuscript.submission.$sourceUri = crossrefEntry?.link

  newManuscript.submission.$title =
    submissionFormTitleType === 'TextField'
      ? crossrefEntry?.title?.replace(/<[^>]*>/g, '') || ''
      : crossrefEntry?.title || ''
  logger.info(
    `${PLUGIN_TAG} creating manuscript with DOI ${DOI} and identifier ${identifier}`,
  )
  return newManuscript
}

const extractReviewsAndDecision = async (
  currentStep,
  manuscriptsFromDocmap,
  logger,
) => {
  return Promise.all(
    currentStep.actions.map(async action => {
      return Promise.all(
        action.outputs.map(async output => {
          if (
            output.type === OUTPUT_TYPE_REVIEW_ARTICLE ||
            output.type === OUTPUT_TYPE_EVALUATION_SUMMARY
          ) {
            const reviewComment = await scrapeDataFromURL(
              output.content[0].url,
              logger,
            )

            const parsedReviewContent = reviewComment
              .replace(/\n\n/g, '<p></p>')
              .replace(/<p>/g, '<p class="paragraph">')

            const findRelevantManuscript = manuscriptsFromDocmap.find(
              manuscript =>
                manuscript.createdOnStepId === currentStep['previous-step'],
            )

            if (!findRelevantManuscript) {
              logger.error(
                `${PLUGIN_TAG} CAN NOT FIND RELEVANT MANUSCRIPT TO ATTACH REVIEWS`,
              )
              return
            }

            findRelevantManuscript.reviews.push({
              jsonData: {
                comment: parsedReviewContent,
              },
              isDecision: output.type === OUTPUT_TYPE_EVALUATION_SUMMARY,
              isImported: true,
            })
          }
        }),
      )
    }),
  )
}

const processStep = async (
  stepId,
  currentStep,
  manuscriptBlueprint,
  manuscriptsFromDocmap,
  submissionFormTitleType,
  crossrefDictionary,
  logger,
) => {
  const DOI = getDOIfromStepInputs(currentStep, logger)
  const identifier = getDocmapIdentifier(currentStep)

  if (!DOI) {
	return
  }

  const shouldCreateManuscriptOutcome = await shouldCreateManuscript(
    currentStep,
  )

  const shouldExtractReviewsAndDecisionOutcome =
    await shouldExtractReviewsAndDecision(currentStep)

  if (shouldCreateManuscriptOutcome) {
    logger.info(
      `${PLUGIN_TAG} creating manuscript version of preprint with DOI ${DOI}`,
    )

    const newManuscript = await createManuscript(
      identifier,
      DOI,
      manuscriptBlueprint,
      submissionFormTitleType,
      crossrefDictionary,
      logger,
    )

    newManuscript.createdOnStepId = stepId
    manuscriptsFromDocmap.push(newManuscript)
  }

  if (shouldExtractReviewsAndDecisionOutcome) {
    logger.info(
      `${PLUGIN_TAG} extracting reviews and decision of preprint with DOI ${DOI}`,
    )
    await extractReviewsAndDecision(currentStep, manuscriptsFromDocmap, logger)
  }
}

const processDocmap = async (
  docmap,
  crossrefDictionary,
  manuscriptBlueprint,
  submissionFormTitleType,
  logger,
) => {
  const manuscriptsFromDocmap = []
  const docmapStepIds = getDocmapStepIds(docmap)

  /* eslint-disable-next-line no-restricted-syntax */
  for (const stepId of docmapStepIds) {
    const currentStep = getStepByKey(docmap, stepId)
    /* eslint-disable-next-line no-await-in-loop */
    await processStep(
      stepId,
      currentStep,
      manuscriptBlueprint,
      manuscriptsFromDocmap,
      submissionFormTitleType,
      crossrefDictionary,
      logger,
    )
  }

  /* eslint-disable-next-line no-param-reassign */
  manuscriptsFromDocmap.forEach(manuscript => delete manuscript.createdOnStepId)

  if (manuscriptsFromDocmap.length === 1) {
    return manuscriptsFromDocmap[0]
  }

  return manuscriptsFromDocmap
}

const generateCrossrefDictionary = async (docmaps, logger) => {
  const res = {}
  const filterArguments = []

  docmaps.forEach(docmap => {
    const dois = getDOIsFromDocmap(docmap, logger)

    dois.forEach(doi => {
      filterArguments.push(`doi:${doi}`)
    })
  })

  const chunks = chunk(filterArguments, 100)
  const delayInterval = 1500

  await Promise.all(
    chunks.map(async (partition, partitionIndex) => {
      await sleep(delayInterval * partitionIndex)

      logger.info(
        `${PLUGIN_TAG} fetching chunk ${partitionIndex + 1}/${
          chunks.length
        } of Crossref data...`,
      )
      let filterValues = ''

      partition.forEach(item => {
        filterValues += `${item},`
      })

      const crossRefs = await getInfoFromCrossrefInBulk(
        filterValues.replace(/.$/, ''),
        logger,
      )

      crossRefs.forEach(crossref => {
        const { DOI, title, resource } = crossref

        if (!DOI) return

        res[DOI.toLowerCase()] = {
          title: title?.[0] || '',
          link: resource?.primary?.URL || '',
        }
      })
    }),
  )

  logger.info(
    `${PLUGIN_TAG} Crossref dictionary built: ${
      Object.keys(res).length
    } entries for ${filterArguments.length} requested DOIs`,
  )

  return res
}

const processDocmaps = async (
  docmaps,
  submissionForm,
  manuscriptBlueprint,
  hasManuscriptWithDoi,
  logger,
  options = {},
) => {
  // TODO: If title is TextField type, strip the HTML tags (WHY??)
  logger.info(
    `${PLUGIN_TAG} retrieving title type based on configured submission form`,
  )

  const submissionFormTitleType = await getSubmissionFormTitleType(
    submissionForm.structure.children,
  )

  logger.info(
    `${PLUGIN_TAG} start docmaps clean-up by removing drafts and already imported`,
  )

  const docmapsCleanFromDraftsAndAlreadyImported = await docmapsCleaner(
    docmaps,
    hasManuscriptWithDoi,
	logger,
    options,
  )

  logger.info(
    `${PLUGIN_TAG} building dictionary of Crossref info for the acquired preprints`,
  )

  const crossRefDictionary = await generateCrossrefDictionary(
    docmapsCleanFromDraftsAndAlreadyImported,
    logger,
  )

  return Promise.all(
    docmapsCleanFromDraftsAndAlreadyImported.map(async docmap => {
      return processDocmap(
        docmap,
        crossRefDictionary,
        manuscriptBlueprint,
        submissionFormTitleType,
        logger,
      )
    }),
  )
}

module.exports = processDocmaps
