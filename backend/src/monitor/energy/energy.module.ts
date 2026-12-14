import { Module } from '@nestjs/common'
import { DatabaseModule } from '../../database/database.module.js'
import { EnergyController } from './energy.controller.js'
import { EnergyService } from './energy.service.js'
import { EnergyWorkerService } from './energy-worker.service.js'
import { TariffService } from './tariff.service.js'

/** Energy accounting: the background worker, the tariff periods and the energy and cost API. */
@Module({
    imports: [DatabaseModule],
    controllers: [EnergyController],
    providers: [EnergyService, EnergyWorkerService, TariffService],
})
export class EnergyModule {}
