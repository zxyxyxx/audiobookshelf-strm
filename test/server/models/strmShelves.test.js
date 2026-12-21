const { expect } = require('chai')
const sinon = require('sinon')
const LibraryItem = require('../../../server/models/LibraryItem')
const filters = require('../../../server/utils/queries/libraryFilters')
const ServerSettings = require('../../../server/objects/settings/ServerSettings')

describe('STRM home shelves', () => {
  let previousSettings
  let previousMetadata

  beforeEach(() => {
    previousSettings = global.ServerSettings
    previousMetadata = global.MetadataPath
    global.MetadataPath = __dirname
  })

  afterEach(() => {
    sinon.restore()
    global.ServerSettings = previousSettings
    global.MetadataPath = previousMetadata
  })

  it('normalizes a partial order, preserves hidden shelves and skips their queries', async () => {
    const settings = new ServerSettings({ homeShowContinueItems: false, homeShowListenAgain: false })
    settings.update({ homeModulesOrder: ['recently-added', 'unknown', 'recently-added'], homeShowListenAgain: 'false' })
    global.ServerSettings = new ServerSettings(settings.toJSON()).toJSONForBrowser()
    expect(global.ServerSettings.homeModulesOrder).to.have.lengthOf(10)
    expect(global.ServerSettings.homeShowListenAgain).to.equal(false)
    const hidden = sinon.stub(filters, 'getMediaFinished').rejects(new Error('hidden shelf queried'))
    sinon.stub(filters, 'getMediaItemsInProgress').rejects(new Error('hidden shelf queried'))
    sinon.stub(filters, 'getNewestPodcastEpisodes').resolves({ libraryItems: [{}], count: 1 })
    sinon.stub(filters, 'getLibraryItemsMostRecentlyAdded').resolves({ libraryItems: [{}], count: 1 })
    const shelves = await LibraryItem.getPersonalizedShelves({ isPodcast: true, mediaType: 'podcast' }, {}, [], 10)
    expect(shelves.map((shelf) => shelf.id)).to.deep.equal(['recently-added', 'newest-episodes'])
    sinon.assert.notCalled(hidden)
  })
})
