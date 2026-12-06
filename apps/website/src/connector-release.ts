// The latest Connect release as this build read it (src/plugins/connector-release.ts), for the pages' download buttons.
import release from 'virtual:minekube/connector-release'
import {describeRelease} from './connector'

export const {version, fileMeta, fileMetaParts} = describeRelease(release)
