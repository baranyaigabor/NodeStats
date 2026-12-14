import { ConflictException, HttpException, HttpStatus } from '@nestjs/common'

/** The agent of the node does not implement log streams, so the user has to update it. */
export function logStreamUnsupportedRefusal(): HttpException {
    return new ConflictException({
        message: 'The agent of this node does not support log streams, update the agent',
        code: 'LOG_STREAM_UNSUPPORTED',
    })
}

/** The account, the node or the stream holds as many streams or browsers as allowed. */
export function logStreamLimitRefusal(message: string): HttpException {
    return new HttpException({ message, code: 'LOG_STREAM_LIMIT' }, HttpStatus.TOO_MANY_REQUESTS)
}

/** The stream is not held by this instance of the server, for example because it ended and was cleaned up. */
export function logStreamGoneRefusal(): HttpException {
    return new HttpException(
        { message: 'The log stream does not exist or has ended, open a new one', code: 'LOG_STREAM_GONE' },
        HttpStatus.GONE,
    )
}
